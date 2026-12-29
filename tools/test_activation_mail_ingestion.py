import contextlib
import copy
import datetime as dt
import email
import email.policy
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest.mock import Mock, patch
import uuid

import activation_mail_ingestion as worker
import business_import_stage as stage
from import_engine_sim import MailSourceRejected, mail_report_disposition


class MailCoverage(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(':memory:')
        self.addCleanup(self.db.close)
        self.db.executescript("""
          CREATE TABLE activation_imports(id,sha256,status,source_kind,company,period_start,period_end,source_at);
          CREATE TABLE activation_observations(import_id,serial,activation_date);
          INSERT INTO activation_imports VALUES
          (1,'prior','complete','operator','Example','2026-01-01','2026-01-03','2026-01-04');
          INSERT INTO activation_observations VALUES (1,'a','2026-01-01'),(1,'b','2026-01-03');
        """)
        self.source = dict(sha256='new', date_start='2026-01-01', date_end='2026-01-05', source_at='2026-01-06')

    def test_existing_hash_and_older_coverage(self):
        self.assertEqual(mail_report_disposition(self.db, {**self.source, 'sha256': 'prior'}, 'EXAMPLE', {}), 'duplicate')
        old = {**self.source, 'date_end': '2026-01-02'}
        self.assertEqual(mail_report_disposition(self.db, old, 'Example', {'a': '2026-01-02'}), 'older')
        equal = {**self.source, 'date_end': '2026-01-03'}
        self.assertEqual(mail_report_disposition(self.db, equal, 'Example', {'a': '2026-01-03'}), 'same-cutoff')

    def test_growth_requires_preserving_previous_identities_and_dates(self):
        rows = {'a': '2026-01-01', 'b': '2026-01-03', 'c': '2026-01-05'}
        self.assertEqual(mail_report_disposition(self.db, self.source, 'Example', rows), 'eligible')
        rows.pop('b')
        rows.update(d='2026-01-03', e='2026-01-04')
        self.assertEqual(mail_report_disposition(self.db, self.source, 'Example', rows), 'partial')

    def test_other_company_does_not_set_cutoff(self):
        rows = {'a': '2026-01-05'}
        self.assertEqual(mail_report_disposition(self.db, self.source, 'Example Two', rows), 'eligible')

    def test_partial_browser_report_preserves_earlier_identities_and_applies_date_corrections(self):
        self.db.executescript("""
          INSERT INTO activation_imports VALUES
          (2,'newer','complete','operator','Example','2026-01-01','2026-01-04','2026-01-05');
          INSERT INTO activation_observations VALUES (2,'b','2026-01-04'),(2,'c','2026-01-04');
        """)
        rows = {'b': '2026-01-04', 'c': '2026-01-04', 'd': '2026-01-05'}
        self.assertEqual(mail_report_disposition(self.db, self.source, 'Example', rows), 'partial')
        self.assertEqual(mail_report_disposition(self.db, self.source, 'Example', {**rows, 'a': '2026-01-01'}), 'eligible')


class WireAuthority(unittest.TestCase):
    def setUp(self):
        self.config = {'operator': 'digi', 'senders': {'source@example.com'},
                       'forwarders': {'forwarder@example.net'}, 'subject': 'activari'}
        self.original = email.message.EmailMessage()
        self.original['From'] = 'source@example.com'
        self.original['Subject'] = 'Activari'
        self.original.set_content('Fictional operator message.')
        self.original.add_attachment(b'workbook bytes', maintype='application', subtype='octet-stream',
                                     filename='example.xlsx')
        self.outer = email.message.EmailMessage()
        self.outer['From'] = 'forwarder@example.net'
        self.outer['Subject'] = 'FW: Activari'
        self.outer.set_content('From: source@example.com\nFictional quoted text.')

    @patch.object(worker, 'signed_message', return_value=True)
    def test_inline_quoted_original_never_suffices(self, signature):
        self.outer.add_attachment(b'workbook bytes', maintype='application', subtype='octet-stream',
                                  filename='example.xlsx')
        with self.assertRaisesRegex(worker.Held, 'original-message-missing'):
            worker.authenticate(self.outer.as_bytes(), self.outer, self.config)
        signature.assert_called_once()

    @patch.object(worker, 'signed_message', side_effect=[True, False])
    def test_forward_requires_original_signature(self, _signature):
        self.outer.add_attachment(self.original)
        with self.assertRaisesRegex(worker.Held, 'original-signature-unverified'):
            worker.authenticate(self.outer.as_bytes(), self.outer, self.config)

    @patch.object(worker, 'signed_message', return_value=True)
    def test_workbook_comes_from_signed_original(self, _signature):
        self.outer.add_attachment(b'different', maintype='application', subtype='octet-stream', filename='example.xlsx')
        self.outer.add_attachment(self.original)
        self.assertEqual(worker.authenticate(self.outer.as_bytes(), self.outer, self.config),
                         ('example.xlsx', b'workbook bytes'))

    def submitted(self, subject='FW: Raport activari'):
        self.config.update(subject='raport activari', trusted_submission_host='mx.example.com')
        msg = copy.deepcopy(self.original)
        msg.replace_header('Subject', subject)
        msg['Return-Path'] = '<source@example.com>'
        for hop in (
            'from localhost (localhost [127.0.0.1]) by mx.example.com (mx.example.com) with ESMTP',
            'from mx.example.com ([127.0.0.1]) by localhost (mx.example.com [127.0.0.1]) '
            '(amavisd-new, port 10024) with ESMTP',
            'from client (unknown [192.0.2.1]) (Authenticated sender: source@example.com) '
            'by mx.example.com (mx.example.com) with ESMTPA',
        ):
            msg['Received'] = hop + ' id ABC123; Mon, 05 Jan 2026 10:00:00 +0200'
        return msg.as_bytes(policy=email.policy.SMTP)

    def tls_submission(self):
        return self.submitted().replace(
            b'(Authenticated sender:',
            b'(using TLSv1.2 with cipher ECDHE-RSA-AES256-GCM-SHA384 (256/256 bits))\r\n'
            b'\t(No client certificate requested) (Authenticated sender:',
        ).replace(b'ESMTPA', b'ESMTPSA')

    @patch.object(worker, 'signed_message', side_effect=AssertionError('unexpected DNS lookup'))
    def test_exact_digi_tls_submission(self, _signature):
        raw = self.tls_submission()
        for candidate in (raw, raw.replace(b'+0200', b'+0200 (EET)'), self.submitted().replace(b'ESMTPA', b'ESMTPSA')):
            msg = email.message_from_bytes(candidate, policy=email.policy.default)
            self.assertEqual(worker.authenticate(candidate, msg, self.config), ('example.xlsx', b'workbook bytes'))

    @patch.object(worker, 'signed_message', return_value=False)
    def test_digi_tls_trace_rejects_unexpected_metadata_and_ambiguous_authority(self, _signature):
        raw = self.tls_submission()
        for before, after in (
            (b'ESMTPSA', b'ESMTPA'), (b'ESMTPSA', b'ESMTPS'), (b'TLSv1.2', b'TLSv1.3'),
            (b'AES256', b'AES128'), (b'256/256', b'128/256'), (b'256/256', b'256/128'),
            (b'(No client certificate requested)', b''), (b'using TLS', b'using tls'),
            (b'(Authenticated sender:', b'(extra) (Authenticated sender:'),
            (b'(Authenticated sender:', b'(Authenticated sender: other@example.com) (Authenticated sender:'),
            (b'source@example.com)', b'other@example.com)'),
            (b'(mx.example.com) with ESMTPSA', b'(other.example.com) with ESMTPSA'),
            (b'from localhost', b'from external'), (b'amavisd-new', b'other'),
            (b'<source@', b'<other@'), (b'From: source@', b'From: other@'),
            (b'+0200', b'+0200 (EET) unexpected'), (b'+0200', b'+0200 (Authenticated sender: other@example.com)'),
        ):
            with self.subTest(change=after):
                candidate = raw.replace(before, after)
                self.assertNotEqual(candidate, raw)
                msg = email.message_from_bytes(candidate, policy=email.policy.default)
                with self.assertRaises(worker.Held):
                    worker.authenticate(candidate, msg, self.config)
        hop = b'Received: from other by mx.example.com; Mon, 05 Jan 2026 10:00:00 +0200\r\n'
        for candidate in (hop + raw, raw.replace(b'Received: from client', hop + b'Received: from client'),
                          b'Return-Path: <source@example.com>\r\n' + raw, b'From: source@example.com\r\n' + raw):
            self.assertNotEqual(candidate, raw)
            msg = email.message_from_bytes(candidate, policy=email.policy.default)
            with self.assertRaises(worker.Held):
                worker.authenticate(candidate, msg, self.config)
        msg = email.message_from_bytes(raw, policy=email.policy.default)
        for override in ({'operator': 'vodafone'}, {'trusted_submission_host': 'other.example.com'},
                         {'trusted_submission_host': None}, {'senders': set(), 'forwarders': {'source@example.com'}}):
            with self.assertRaises(worker.Held):
                worker.authenticate(raw, msg, {**self.config, **override})

    @patch.object(worker, 'signed_message', side_effect=AssertionError('unexpected DNS lookup'))
    def test_local_sender_with_ordinary_forward_and_subject_variants(self, _signature):
        for subject in ('FW: Raport activari ', 'Activări Digi', 'Re: Fwd: DIGI_Activari_01-04',
                        'Raport de activare SIM Digi', 'Activările DIGI 1–4 ianuarie'):
            with self.subTest(subject=subject):
                raw = self.submitted(subject)
                msg = email.message_from_bytes(raw, policy=email.policy.default)
                self.assertEqual(worker.authenticate(raw, msg, self.config), ('example.xlsx', b'workbook bytes'))

    @patch.object(worker, 'signed_message', return_value=False)
    def test_local_authority_is_bound_to_sender_relay_and_operator(self, _signature):
        raw = self.submitted()
        for candidate in (
            raw.replace(b'ESMTPA', b'ESMTP'),
            raw.replace(b'source@example.com)', b'other@example.com)'),
            raw.replace(b'<source@', b'<other@'),
            raw.replace(b'From: source@', b'From: other@'),
            raw.replace(b'From: source@', b'From: other@example.com, source@'),
            raw.replace(b'mx.example.com', b'mx.example.net'),
            raw.replace(b'from localhost', b'from external'),
            b'Received: from other by mx.example.com; Mon, 05 Jan 2026 10:00:00 +0200\r\n' + raw,
            self.submitted('Dezactivări Digi'), self.submitted('Activări Vodafone'), self.submitted('Stoc Digi'),
        ):
            msg = email.message_from_bytes(candidate, policy=email.policy.default)
            with self.assertRaises(worker.Held):
                worker.authenticate(candidate, msg, self.config)
        msg = email.message_from_bytes(raw, policy=email.policy.default)
        for override in ({'operator': 'vodafone'}, {'trusted_submission_host': None}):
            with self.assertRaisesRegex(worker.Held, 'original-signature-unverified'):
                worker.authenticate(raw, msg, {**self.config, **override})

    def test_scan_stages_local_report_once(self):
        raw = self.submitted('Digi - ACTIVĂRI 01-04')
        client = Mock()
        client.uidl.return_value = b'+OK', [b'1 local'], 0
        client.top.return_value = client.retr.return_value = b'+OK', raw.splitlines(), 0
        client.list.return_value = b'+OK 3000'
        now = dt.datetime.fromisoformat('2026-01-05T11:00:00+02:00')
        self.config.update(start='2026-01-01T00:00:00+02:00')
        metadata = dict(sha256=worker.digest(b'workbook bytes'), date_start='2026-01-01',
                        date_end='2026-01-04', source_at='2026-01-05')
        with tempfile.TemporaryDirectory() as work, patch.object(worker, 'mailbox', lambda: contextlib.nullcontext(client)), \
                patch.object(worker, 'inspect_workbook', return_value=(metadata, b'workbook bytes')) as inspect:
            state = Path(work)
            self.assertEqual(worker.scan(state, self.config, work, now)['mail']['uid'], 'local')
            self.assertEqual((state / 'pending.xlsx').read_bytes(), b'workbook bytes')
            self.assertIsNone(worker.scan(state, self.config, work, now))
            inspect.assert_called_once()

    @patch.object(worker, 'signed_message', return_value=True)
    def test_signed_sender_with_raw_utf8_display_name(self, signature):
        raw = self.original.as_bytes(policy=email.policy.SMTP).replace(
            b'From: source@example.com', 'From: Știri <source@example.com>'.encode())
        msg = email.message_from_bytes(raw, policy=email.policy.default)
        self.assertEqual(worker.authenticate(raw, msg, self.config), ('example.xlsx', b'workbook bytes'))
        signature.assert_called_once()
        bad = email.message_from_bytes(raw.replace(b'source@', 'sourcé@'.encode()), policy=email.policy.default)
        self.assertEqual(worker.sender(bad), '')

    @patch.object(worker, 'signed_message', return_value=True)
    def test_listed_sender_can_supply_one_attached_report(self, signature):
        self.outer.replace_header('From', 'source@example.com')
        self.original.replace_header('From', 'different@example.org')
        self.outer.add_attachment(self.original)
        self.assertEqual(worker.authenticate(self.outer.as_bytes(), self.outer, self.config),
                         ('example.xlsx', b'workbook bytes'))
        signature.assert_called_once()
        multiple = copy.deepcopy(self.outer)
        multiple.add_attachment(self.original)
        with self.assertRaisesRegex(worker.Held, 'ambiguous-workbook'):
            worker.authenticate(multiple.as_bytes(), multiple, self.config)
        self.outer.add_attachment(b'other', maintype='application', subtype='octet-stream', filename='other.xlsx')
        with self.assertRaisesRegex(worker.Held, 'ambiguous-workbook'):
            worker.authenticate(self.outer.as_bytes(), self.outer, self.config)

    @patch.object(worker, 'signed_message', return_value=True)
    def test_signed_original_accepts_variant_but_forwarder_still_needs_exact_subject(self, signature):
        self.original.replace_header('Subject', 'Activări Digi')
        self.outer.add_attachment(self.original)
        self.assertEqual(worker.authenticate(self.outer.as_bytes(), self.outer, self.config),
                         ('example.xlsx', b'workbook bytes'))
        self.assertEqual(signature.call_count, 2)
        self.outer.replace_header('Subject', 'Activări Digi')
        with self.assertRaisesRegex(worker.Held, 'sender-not-authorized'):
            worker.authenticate(self.outer.as_bytes(), self.outer, self.config)

    def test_ambiguous_subject_is_rejected(self):
        raw = b'Subject: Activari\r\n' + self.original.as_bytes(policy=email.policy.SMTP)
        malformed = email.message_from_bytes(raw, policy=email.policy.default)
        self.assertFalse(worker.permitted(malformed, self.config['senders'], self.config['subject']))


class Recovery(unittest.TestCase):
    def setUp(self):
        self.scratch = tempfile.TemporaryDirectory()
        self.addCleanup(self.scratch.cleanup)
        self.root = Path(self.scratch.name)
        self.bytes = b'fictional workbook'
        self.op = dict(id=str(uuid.uuid4()), filename='example.xlsx', sha256=worker.digest(self.bytes),
                       size=len(self.bytes), date_start='2026-01-01', date_end='2026-01-03',
                       source_at='2026-01-04', count=2, company='Example', phase='preview')
        self.client = Mock(kind='sim_activations_vodafone', actor='service-activation-mail-vodafone')
        self.ready = {'id': self.op['id'], 'source': copy.deepcopy(self.op), 'kind': self.client.kind,
                      'actor': {'id': self.client.actor}, 'channel': 'mail', 'state': 'ready', 'phase': 'preview',
                      'preview_hash': 'a' * 64, 'preview': dict(mailDisposition='eligible', provider='vodafone',
                      sourceKind='operator', sourceAt='2026-01-04', rows=2, observedEnd='2026-01-03', company='Example')}
        (self.root / 'pending.xlsx').write_bytes(self.bytes)
        worker.write_json(self.root / 'operation.json', self.op)

    def test_same_id_resumes_preview_and_holds_after_commit_uncertainty(self):
        self.client.status.return_value = None
        self.client.submit.return_value = self.ready
        self.client.commit.side_effect = worker.TransportError('disconnected')
        with self.assertRaises(worker.TransportError):
            worker.advance(self.root, self.client, 'vodafone', self.op)
        pinned = worker.read_json(self.root / 'operation.json')
        self.assertEqual(pinned['id'], self.op['id'])
        self.assertEqual(pinned['phase'], 'commit')
        self.assertEqual(pinned['preview_hash'], self.ready['preview_hash'])
        with self.assertRaisesRegex(worker.Held, 'commit-requires-reconciliation'):
            worker.advance(self.root, self.client, 'vodafone', pinned)
        self.client.submit.assert_called_once()
        self.client.commit.assert_called_once()

    def test_duplicate_finishes_without_commit(self):
        self.ready['preview']['mailDisposition'] = 'duplicate'
        self.client.status.return_value = self.ready
        self.assertFalse(worker.advance(self.root, self.client, 'vodafone', self.op))
        self.assertEqual(worker.read_json(self.root / 'outcomes.json')[self.op['sha256']]['decision'], 'duplicate')
        self.client.commit.assert_not_called()

    def test_noncommitting_engine_failure_preserves_workbook(self):
        self.client.status.return_value = {**self.ready, 'state': 'failed'}
        with self.assertRaisesRegex(worker.Held, 'preview-requires-reconciliation'):
            worker.advance(self.root, self.client, 'vodafone', self.op)
        self.assertEqual(worker.read_json(self.root / 'operation.json'), self.op)
        self.assertEqual((self.root / 'pending.xlsx').read_bytes(), self.bytes)
        self.assertFalse((self.root / 'outcomes.json').exists())
        self.client.commit.assert_not_called()

    def test_definitive_mail_source_rejection_allows_mailbox_to_continue(self):
        error = {'code': 'mail_source_rejected'}
        self.client.status.return_value = {**self.ready, 'state': 'failed', 'error': error}
        self.assertFalse(worker.advance(self.root, self.client, 'vodafone', self.op))
        self.assertFalse((self.root / 'operation.json').exists())
        self.assertEqual(worker.read_json(self.root / 'outcomes.json')[self.op['sha256']]['decision'], 'preview-rejected')
        self.client.commit.assert_not_called()

    def test_stage_classifies_only_definitive_mail_workbook_rejection(self):
        context = {'jobId': self.op['id'], 'kind': self.client.kind,
                   'actorId': self.client.actor, 'sourceHash': self.op['sha256']}
        request = {'mode': 'execute', 'action': 'preview', 'job': self.ready}
        with patch.object(stage, 'validate_private_stage', return_value=(self.root, context)):
            with patch('import_engine_sim.run', side_effect=MailSourceRejected('incompatible workbook')):
                result = stage.run(request)
            self.assertEqual(result['state'], 'failed')
            self.assertEqual(result['error']['code'], 'mail_source_rejected')
            with patch('import_engine_sim.run', side_effect=OSError('temporary unavailable storage')):
                with self.assertRaises(OSError):
                    stage.run(request)


class MailboxBatch(unittest.TestCase):
    def test_mail_clock_offset_and_missing_key_defer_without_consuming_the_uid(self):
        msg = email.message.EmailMessage()
        msg['Received'] = 'by example.net; Mon, 05 Jan 2026 12:00:00 +0200'
        msg['From'] = 'operator@example.net'
        msg['Subject'] = 'Activari'
        msg.set_content('Fictional workbook')
        lines = msg.as_bytes(policy=email.policy.SMTP).splitlines()
        client = Mock()
        client.uidl.return_value = b'+OK', [b'1 offset-clock'], 0
        client.top.return_value = b'+OK', lines, 0
        client.list.return_value = b'+OK 300'
        client.retr.return_value = b'+OK', lines, 0
        now = dt.datetime.fromisoformat('2026-01-05T11:00:00+02:00')
        config = {'operator': 'digi', 'start': '2026-01-01T00:00:00+02:00',
                  'senders': {'operator@example.net'}, 'forwarders': set(), 'subject': 'activari'}
        with tempfile.TemporaryDirectory() as work, patch.object(worker, 'mailbox', lambda: contextlib.nullcontext(client)):
            state = Path(work)
            fault = worker.RetryMail('signature-key-unavailable')
            with patch.object(worker, 'authenticate', side_effect=fault) as authenticate, patch('builtins.print'):
                self.assertIsNone(worker.scan(state, config, work, now))
                authenticate.assert_not_called()
                self.assertEqual(worker.read_json(state / 'deferred.json')['offset-clock']['attempts'], 1)
                self.assertIsNone(worker.scan(state, config, work, now + dt.timedelta(hours=3)))
                authenticate.assert_called_once()
            self.assertEqual(worker.read_json(state / 'deferred.json')['offset-clock']['attempts'], 2)
            self.assertNotIn('offset-clock', worker.read_json(state / 'seen.json'))

    def test_backlog_keeps_progress_past_rejected_mail(self):
        msg = email.message.EmailMessage()
        msg['Received'] = 'by example.net; Mon, 05 Jan 2026 10:00:00 +0200'
        msg['From'] = 'operator@example.net'
        msg['Subject'] = 'Activari'
        msg.set_content('Fictional workbook')
        lines = msg.as_bytes(policy=email.policy.SMTP).splitlines()
        client = Mock()
        max_mail = worker.MAX_CANDIDATES + 1
        client.uidl.return_value = b'+OK', [f'{n} item-{n}'.encode() for n in range(1, max_mail + 1)], 0
        client.top.return_value = b'+OK', lines, 0
        client.list.return_value = b'+OK 300'
        client.retr.return_value = b'+OK', lines, 0
        now = dt.datetime.fromisoformat('2026-01-05T11:00:00+02:00')
        config = {'operator': 'digi', 'start': '2026-01-01T00:00:00+02:00',
                  'senders': {'operator@example.net'}, 'forwarders': set(), 'subject': 'activari'}
        with tempfile.TemporaryDirectory() as work, patch.object(worker, 'mailbox', lambda: contextlib.nullcontext(client)):
            state = Path(work)
            with patch.object(worker, 'authenticate', side_effect=worker.Held('original-signature-unverified')), patch('builtins.print'):
                self.assertIsNone(worker.scan(state, config, work, now))
            self.assertEqual(len(worker.read_json(state / 'seen.json')), worker.MAX_CANDIDATES)
            self.assertFalse((state / 'cursor.json').exists())
            metadata = dict(filename='example.xlsx', sha256=worker.digest(b'fictional'), size=9,
                            date_start='2026-01-01', date_end='2026-01-04', source_at='2026-01-05',
                            count=1, company='Example')
            with patch.object(worker, 'authenticate', return_value=('example.xlsx', b'fictional')), patch.object(
                    worker, 'inspect_workbook', return_value=(metadata, b'fictional')):
                op = worker.scan(state, config, work, now)
            self.assertEqual(op['sha256'], worker.digest(b'fictional'))
            self.assertEqual(worker.read_json(state / 'cursor.json')['latest_uid'], f'item-{max_mail}')


if __name__ == '__main__':
    unittest.main()
