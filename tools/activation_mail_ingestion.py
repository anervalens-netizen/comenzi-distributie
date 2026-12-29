#!/usr/bin/env python3
"""Read authenticated operator workbooks and drive the existing Comenzi import journal."""
import argparse
import contextlib
import datetime as dt
import email
import email.errors
import email.policy
import fcntl
import hashlib
import io
import json
import os
from pathlib import Path
import poplib
import re
import ssl
import tempfile
import time
import unicodedata
import uuid
import zipfile
from email.utils import parsedate_to_datetime
from urllib.error import HTTPError
from urllib.parse import quote, urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener
from zoneinfo import ZoneInfo

from activations import validate_workbook_inventory
from import_engine_sim import mail_report_rows, metadata_period

TZ = ZoneInfo('Europe/Bucharest')
MAX_FILE = 8 * 1024 * 1024
MAX_SCAN = 250
MAX_CANDIDATES = 25
MAX_MAIL_RETRIES = 3
VODAFONE_FILENAME = re.compile(r'(\d{4}-\d{2}-\d{2}) Activari Zilnice - (.+)\.xlsx', re.I)
SHA256 = re.compile(r'[a-f0-9]{64}')


class Held(Exception):
    """Only fixed diagnostic codes are allowed in the journal."""


class RetryMail(Exception):
    """A temporary mail check uses the bounded rescan schedule."""


class TransportError(Exception):
    pass


def require(condition, code):
    if not condition:
        raise Held(code)


def digest(content):
    return hashlib.sha256(content).hexdigest()


def read_json(path, default=None):
    return json.loads(path.read_text()) if path.exists() else default


def durable_write(path, data):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as stream:
        temporary = Path(stream.name)
        try:
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
            os.replace(temporary, path)
        finally:
            temporary.unlink(missing_ok=True)
    sync_directory(path.parent)


def sync_directory(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def write_json(path, data):
    durable_write(path, json.dumps(data, separators=(',', ':')).encode())


def normalized(text):
    return ''.join(c for c in unicodedata.normalize('NFKD', text.casefold()) if not unicodedata.combining(c))


def sender(message):
    values = message.get_all('From', [])
    if len(values) != 1 or len(values[0].addresses) != 1:
        return ''
    # Raw UTF-8 in the display name can produce a decoding defect even
    # when the actual mailbox is an unambiguous ASCII address.
    if any(not isinstance(d, email.errors.UndecodableBytesDefect) for d in values[0].defects):
        return ''
    address = values[0].addresses[0]
    if not address.username or not address.domain or not address.addr_spec.isascii():
        return ''
    return address.addr_spec.casefold()


def permitted(message, allowlist, subject, *, digi=False):
    subjects = message.get_all('Subject', [])
    if len(subjects) != 1:
        return False
    actual = normalized(str(subjects[0])).strip()
    actual = re.sub(r'^(?:(?:fw|fwd|re):\s*)+', '', actual)
    if sender(message) not in allowlist:
        return False
    if actual == subject:
        return True
    words = set(re.findall(r'[^\W_]+', actual))
    return digi and 'vodafone' not in words and bool(words & {'activari', 'activarile', 'activare'})


def direct_report(message, config):
    return permitted(message, config['senders'], config['subject'], digi=config['operator'] == 'digi')


def local_submission(message, config):
    # Only trust the configured mailbox's own Postfix submission trace immediately
    # beneath its two loopback filter hops. Never search lower, sender-supplied headers.
    host = config.get('trusted_submission_host')
    address = sender(message)
    if config['operator'] != 'digi' or not host or address not in config['senders']:
        return False
    paths = message.get_all('Return-Path', [])
    if not address or len(paths) != 1 or str(paths[0]).casefold() != f'<{address}>':
        return False
    hops = [' '.join(value.split()) for key, value in message.raw_items() if key.lower() == 'received']
    if len(hops) < 3:
        return False
    mx = re.escape(host)
    loopback = r'\[127\.0\.0\.1\]'
    relay = rf'by {mx} \({mx}\) with'
    transport, protocol, stamp = '', 'ESMTPS?A', r'[^;]+'
    if 'using tls' in hops[2].casefold():
        # A second, exact Postfix trace. TLS annotations never replace SMTP
        # authentication, and must not hide another hop or a second identity.
        if len(hops) != 3:
            return False
        tls = ('(using TLSv1.2 with cipher ECDHE-RSA-AES256-GCM-SHA384 (256/256 bits)) '
               '(No client certificate requested)')
        transport = rf'(?-i:{re.escape(tls)}) '
        protocol = r'(?-i:ESMTPSA)'
        stamp = (r'(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), (?:0?[1-9]|[12]\d|3[01]) '
                 r'(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} '
                 r'(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d [+-](?:0\d|1[0-4])[0-5]\d(?: \([A-Z]{2,5}\))?')
    received = (
        rf'from localhost \(localhost {loopback}\) {relay} ESMTP',
        rf'from {mx} \({loopback}\) by localhost \({mx} {loopback}\) \(amavisd-new, port \d+\) with ESMTP',
        rf'from [\w.-]+ \([\w.-]+ \[[\da-f:.]+\]\) {transport}\(Authenticated sender: {re.escape(address)}\) {relay} {protocol}',
    )
    return all(re.fullmatch(pattern + rf' id [\w-]+; {stamp}', hop, re.I | re.ASCII)
               for pattern, hop in zip(received, hops))


def dns_key(name, timeout=5):
    import dns.exception
    import dns.resolver
    try:
        answers = dns.resolver.resolve(name.decode('ascii'), 'TXT', lifetime=timeout, search=False)
    except dns.exception.DNSException:
        raise RetryMail('signature-key-unavailable') from None
    values = [b''.join(answer.strings) for answer in answers]
    return values[0] if len(values) == 1 else None


def signed_message(raw, message):
    import dkim
    domain = sender(message).rsplit('@', 1)[-1]
    key_unavailable = False
    for index, value in enumerate(message.get_all('DKIM-Signature', [])):
        tags = dict(re.findall(r'(?:^|;)\s*([a-z]+)\s*=\s*([^;]*?)\s*(?=;|$)', str(value), re.I))
        covered = set(re.sub(r'\s', '', tags.get('h', '').lower()).split(':'))
        if tags.get('d', '').lower() != domain or 'l' in tags or not {'from', 'subject'} <= covered:
            continue
        try:
            if dkim.DKIM(raw, minkey=2048).verify(idx=index, dnsfunc=dns_key):
                return True
        except RetryMail:
            key_unavailable = True
        except dkim.DKIMException:
            continue
    if key_unavailable:
        raise RetryMail('signature-key-unavailable')
    return False


def wire_date(message):
    # The first Received header is the receipt inserted by the configured mailbox.
    trace = str(message.get('Received', ''))
    require(';' in trace, 'missing-receipt-time')
    value = parsedate_to_datetime(trace.rsplit(';', 1)[1].strip())
    require(value.tzinfo is not None, 'missing-receipt-time')
    return value


def workbook_attachment(message, *, allow_attached_report=False):
    # A listed Digi sender can supply the workbook directly or in one
    # attached message. Count across both locations to reject conflicts.
    if allow_attached_report:
        originals = [part for part in message.walk() if part.get_content_type() == 'message/rfc822']
        require(len(originals) <= 1 and all(len(part.get_payload()) == 1 for part in originals),
                'ambiguous-workbook')

    def parts(item):
        if item.get_content_type() == 'message/rfc822' and not allow_attached_report:
            return
        if item.is_multipart():
            for child in item.iter_parts():
                yield from parts(child)
        else:
            yield item
    items = [part for part in parts(message) if (part.get_filename() or '').lower().endswith('.xlsx')]
    require(len(items) == 1, 'ambiguous-workbook')
    name = items[0].get_filename()
    content = items[0].get_payload(decode=True) or b''
    require(0 < len(content) <= MAX_FILE and '/' not in name and '\\' not in name
            and len(name) <= 250 and not any(ord(c) < 32 for c in name), 'invalid-workbook-attachment')
    return name, content


def authenticate(raw, message, config):
    require(not any(part.defects for part in message.walk()), 'malformed-message')
    if direct_report(message, config):
        require(local_submission(message, config) or signed_message(raw, message),
                'original-signature-unverified')
        return workbook_attachment(message, allow_attached_report=config['operator'] == 'digi')
    require(config['operator'] == 'digi' and permitted(message, config['forwarders'], config['subject']),
            'sender-not-authorized')
    require(signed_message(raw, message), 'forwarder-signature-unverified')
    originals = [part for part in message.walk() if part.get_content_type() == 'message/rfc822']
    require(len(originals) == 1 and len(originals[0].get_payload()) == 1, 'original-message-missing')
    original = originals[0].get_payload(0)
    original_raw = original.as_bytes(policy=email.policy.SMTP.clone(refold_source='none'))
    require(direct_report(original, config) and signed_message(original_raw, original),
            'original-signature-unverified')
    # The original's whole-body signature authenticates the workbook bytes.
    return workbook_attachment(original)


def inspect_workbook(content, name, received, config, temporary):
    provider = config['operator']
    if provider == 'vodafone':
        import msoffcrypto
        office = msoffcrypto.OfficeFile(io.BytesIO(content))
        require(office.is_encrypted(), 'encrypted-workbook-required')
        office.load_key(password=credential('workbook-password'), verify_password=True)
        with io.BytesIO() as output:
            office.decrypt(output, verify_integrity=True)
            content = output.getvalue()
    require(0 < len(content) <= MAX_FILE, 'workbook-too-large')
    company = config['company']
    with tempfile.TemporaryDirectory(dir=temporary) as directory:
        path = Path(directory) / 'source.xlsx'
        path.write_bytes(content)
        with zipfile.ZipFile(path) as archive:
            validate_workbook_inventory(archive)
            require(not any('vbaproject' in member.lower() or 'externallinks/' in member.lower()
                            for member in archive.namelist()), 'active-workbook')
        declared = metadata_period(path, 'activari' if provider == 'digi' else 'Detailed SIM')
        observed = mail_report_rows(path, provider, company, '1900-01-01', '9999-12-31')
    require(bool(observed), 'empty-report')
    first, last = min(observed.values()), max(observed.values())
    start, end = declared or (first, last)
    source_at = received.astimezone(TZ).date().isoformat()
    require(start <= first <= last == end <= source_at and start[:7] == end[:7]
            and start.endswith('-01'), 'partial-report')
    if provider == 'vodafone':
        label = VODAFONE_FILENAME.fullmatch(name)
        require(label and label[1] == end, 'filename-period-mismatch')
        require(normalized(label[2]) == normalized(config['workbook_company']), 'wrong-workbook-company')
    return dict(filename=name, sha256=digest(content), size=len(content), date_start=start,
                date_end=end, source_at=source_at, count=len(observed), company=company), content


def credential(name):
    value = (Path(os.environ['CREDENTIALS_DIRECTORY']) / name).read_text().strip()
    require(bool(value), 'missing-credential')
    return value


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


class Comenzi:
    def __init__(self, base, provider):
        url = urlsplit(base)
        require(url.scheme == 'http' and url.hostname in ('127.0.0.1', '::1')
                and not (url.username or url.password or url.path or url.query or url.fragment),
                'invalid-application-url')
        self.base = base
        self.kind = 'sim_activations_' + provider
        self.actor = 'service-activation-mail-' + provider
        self.client = build_opener(ProxyHandler({}), NoRedirect())
        self.cookie = ''
        self.call('/api/auth/login', {'username': 'service.activation.mail.' + provider,
                                     'password': credential('application-password')}, login=True)

    def call(self, path, body=None, headers=None, login=False):
        headers = dict(headers or {})
        if self.cookie:
            headers['Cookie'] = self.cookie
        if isinstance(body, dict):
            headers['Content-Type'] = 'application/json'
            body = json.dumps(body).encode()
        try:
            with self.client.open(Request(self.base + path, data=body, headers=headers), timeout=30) as reply:
                if login:
                    cookies = reply.headers.get_all('Set-Cookie', [])
                    match = [value.split(';', 1)[0] for value in cookies if value.startswith('mobiup_session=')]
                    require(len(match) == 1, 'application-session-missing')
                    self.cookie = match[0]
                data = reply.read(1024 * 1024 + 1)
        except HTTPError as error:
            if error.code == 404 and path.startswith('/api/imports/jobs/') and body is None:
                return None
            raise TransportError('application-http-' + str(error.code)) from None
        require(len(data) <= 1024 * 1024, 'oversize-application-response')
        value = json.loads(data)
        if login:
            require((value.get('user') or {}).get('id') == self.actor, 'application-identity-mismatch')
        return value

    def status(self, ident):
        value = self.call('/api/imports/jobs/' + ident)
        return value['job'] if value else None

    def submit(self, op, content):
        return self.call('/api/imports/jobs', content, {
            'Content-Type': 'application/octet-stream',
            'X-Import-Id': op['id'], 'X-Import-Kind': self.kind, 'X-Import-Channel': 'mail',
            'X-Import-Filename': quote(op['filename'], safe=''),
            'X-Import-Sha256': op['sha256'], 'X-Import-Date-Start': op['date_start'],
            'X-Import-Date-End': op['date_end'], 'X-Import-Source-At': op['source_at'],
            'X-Import-Company': op['company'],
        })['job']

    def commit(self, op):
        return self.call('/api/imports/jobs/' + op['id'] + '/commit',
                         {'preview_hash': op['preview_hash'], 'options': {}})['job']


def check_job(job, op, client):
    source = job.get('source') or {}
    require(job.get('id') == op['id'] and job.get('kind') == client.kind and job.get('channel') == 'mail'
            and (job.get('actor') or {}).get('id') == client.actor and all(
                source.get(k) == op[k] for k in ('sha256', 'size', 'date_start', 'date_end', 'source_at')),
            'journal-identity-mismatch')


def matching_receipt(job, op, operator):
    receipt = job.get('receipt') or {}
    return (receipt.get('verified') is True and receipt.get('database') == 'postgresql'
            and receipt.get('effect') in {'published', 'no_change'}
            and receipt.get('source_sha256') == op['sha256'] and receipt.get('source_at') == op['source_at']
            and receipt.get('provider') == operator and receipt.get('source_kind') == 'operator'
            and receipt.get('declared_period') == {'start': op['date_start'], 'end': op['date_end']}
            and str(receipt.get('company')).casefold() == op['company'].casefold()
            and receipt.get('actor') == job.get('actor') and bool(job.get('action_id'))
            and receipt.get('action_id') == job['action_id'])


def finish(state, op, decision, receipt=None):
    path = state / 'outcomes.json'
    outcomes = read_json(path, {})
    outcomes.pop(op['sha256'], None)
    outcomes[op['sha256']] = {'decision': decision, 'through': op['date_end'], 'receipt': receipt,
                              'mail': op.get('mail')}
    write_json(path, dict(list(outcomes.items())[-1000:]))
    (state / 'operation.json').unlink(missing_ok=True)
    (state / 'pending.xlsx').unlink(missing_ok=True)
    sync_directory(state)
    print('decision=' + decision, flush=True)


def advance(state, client, operator, op):
    path = state / 'operation.json'
    require(op['phase'] in {'preview', 'commit'} and str(uuid.UUID(op['id'])) == op['id']
            and SHA256.fullmatch(op['sha256']), 'operation-requires-reconciliation')
    job = client.status(op['id'])
    if job is None:
        require(op['phase'] == 'preview', 'commit-requires-reconciliation')
        # A preview never publishes. Both staging and engine admission are
        # idempotent on this exact UUID, source, channel and actor.
        content = (state / 'pending.xlsx').read_bytes()
        require(len(content) == op['size'] and digest(content) == op['sha256'], 'retained-source-mismatch')
        job = client.submit(op, content)
    check_job(job, op, client)
    status = job['state']
    if status == 'completed':
        require(matching_receipt(job, op, operator), 'receipt-requires-reconciliation')
        receipt = job['receipt']
        finish(state, op, receipt['effect'], receipt)
        return False
    if status in {'queued', 'running', 'committing', 'committed_refresh_pending'}:
        return True
    if status in {'failed', 'uncertain'} and op['phase'] == 'preview' and job.get('phase') == 'preview':
        if status == 'failed' and (job.get('error') or {}).get('code') == 'mail_source_rejected':
            finish(state, op, 'preview-rejected')
            return False
        # The engine owns retries and the exact action receipt. It cannot
        # requeue a terminal preview through the public HTTP contract.
        raise Held('preview-requires-reconciliation')
    require(status == 'ready' and job.get('phase') == 'preview', 'operation-requires-reconciliation')
    preview = job.get('preview') or {}
    decision = preview.get('mailDisposition')
    if decision in {'duplicate', 'older', 'same-cutoff', 'partial'}:
        require(op['phase'] == 'preview', 'commit-requires-reconciliation')
        finish(state, op, decision)
        return False
    require(decision == 'eligible' and preview.get('provider') == operator
            and preview.get('sourceKind') == 'operator' and preview.get('sourceAt') == op['source_at']
            and preview.get('rows') == op['count'] and preview.get('observedEnd') == op['date_end']
            and not preview.get('alreadyImported') and not preview.get('rowsWithIssues')
            and str(preview.get('company')).casefold() == op['company'].casefold()
            and SHA256.fullmatch(job.get('preview_hash') or ''), 'preview-mismatch')
    if op['phase'] == 'preview':
        op.update(phase='commit', preview_hash=job['preview_hash'])
        write_json(path, op)
    else:
        require(op.get('preview_hash') == job['preview_hash'], 'commit-requires-reconciliation')
    # The engine accepts only the previously pinned confirmation and returns
    # its original action for duplicate requests. Poll before any retry.
    client.commit(op)
    return True


@contextlib.contextmanager
def mailbox():
    client = poplib.POP3_SSL(os.environ['CHECK_POP_HOST'], int(os.environ.get('CHECK_POP_PORT', '995')),
                            timeout=15, context=ssl.create_default_context())
    try:
        client.user(os.environ['POP3_USERNAME'])
        client.pass_(credential('mailbox-password'))
        yield client
    finally:
        try:
            client.quit()
        except (OSError, poplib.error_proto):
            client.close()


def scan(state, config, temporary, now):
    seen_path = state / 'seen.json'
    seen = read_json(seen_path, {})
    first = max(dt.datetime.fromisoformat(config['start']), now - dt.timedelta(days=45))
    seen = {key: value for key, value in seen.items() if dt.datetime.fromisoformat(value) >= first}
    outcomes = read_json(state / 'outcomes.json', {})
    deferred_path = state / 'deferred.json'
    deferred = read_json(deferred_path, {})
    candidates = []
    cursor_path = state / 'cursor.json'
    cursor = read_json(cursor_path, {}).get('latest_uid')
    with mailbox() as client:
        _, ids, _ = client.uidl()
        ids = sorted((row.decode('ascii').split(maxsplit=1) for row in ids), key=lambda entry: int(entry[0]))
        current_uids = {uid for _, uid in ids}
        deferred = {key: item for key, item in deferred.items() if key in current_uids}
        # If the server expired our cursor, start at the oldest retained item.
        # The seen map, time gate and canonical hash prevent duplicate effects.
        start = next((i + 1 for i, (_, uid) in enumerate(ids) if uid == cursor), 0)
        batch = ids[start:start + MAX_SCAN]
        examined = 0
        for number, uid in reversed(batch):
            waiting = deferred.get(uid)
            if uid in seen or waiting and dt.datetime.fromisoformat(waiting['retry_at']) > now:
                continue
            number = int(number)
            _, lines, _ = client.top(number, 0)
            envelope = email.message_from_bytes(b'\r\n'.join(lines) + b'\r\n', policy=email.policy.default)
            try:
                if not (direct_report(envelope, config) or
                        permitted(envelope, config['forwarders'], config['subject'])):
                    seen[uid] = now.isoformat()
                    continue
                received = wire_date(envelope)
                if received < first:
                    seen[uid] = now.isoformat()
                    continue
                if received > now + dt.timedelta(minutes=5):
                    raise RetryMail('receipt-in-future')
                if examined >= MAX_CANDIDATES:
                    break
                examined += 1
                require(0 < int(client.list(number).split()[-1]) <= MAX_FILE * 2, 'message-too-large')
                _, lines, _ = client.retr(number)
                raw = b'\r\n'.join(lines) + b'\r\n'
                require(len(raw) <= MAX_FILE * 2, 'message-too-large')
                message = email.message_from_bytes(raw, policy=email.policy.default)
                require(wire_date(message) == received, 'receipt-time-mismatch')
                name, attachment = authenticate(raw, message, config)
                op, content = inspect_workbook(attachment, name, received, config, temporary)
                op['mail'] = {'uid': uid, 'wire_sha256': digest(raw), 'received_at': received.isoformat()}
                if op['sha256'] in outcomes:
                    seen[uid] = now.isoformat()
                    print('decision=already-recorded', flush=True)
                else:
                    candidates.append((op, content, uid))
            except Held as error:
                seen[uid] = now.isoformat()
                print('held=' + str(error), flush=True)
            except Exception:
                attempts = (deferred.get(uid) or {}).get('attempts', 0) + 1
                if attempts < MAX_MAIL_RETRIES:
                    deferred[uid] = {'attempts': attempts, 'retry_at': (now + dt.timedelta(hours=3)).isoformat()}
                else:
                    seen[uid] = now.isoformat()
                print('held=invalid-or-unavailable-mail-source', flush=True)
    for uid in seen.keys() & deferred.keys():
        del deferred[uid]
    write_json(deferred_path, deferred)

    def save_progress():
        write_json(seen_path, seen)
        # Never advance beyond an unprocessed item, including one deferred
        # after a temporary error or left by the bounded candidate scan.
        through = None
        for _, uid in batch:
            if uid not in seen:
                break
            through = uid
        if through is not None:
            write_json(cursor_path, {'latest_uid': through})

    if not candidates:
        save_progress()
        return None
    candidates.sort(key=lambda result: result[0]['date_end'], reverse=True)
    op, content, uid = candidates[0]
    same_cutoff = [other_uid for other, _, other_uid in candidates if other['date_end'] == op['date_end']]
    if any(other['date_end'] == op['date_end'] and other['sha256'] != op['sha256']
           for other, _, _ in candidates):
        for other_uid in same_cutoff:
            seen[other_uid] = now.isoformat()
        save_progress()
        raise Held('same-cutoff-conflict')
    provider = config['operator']
    op.update(id=str(uuid.uuid5(uuid.NAMESPACE_URL, provider + '-operator|' +
               '|'.join(op[key] for key in ('sha256', 'date_start', 'date_end', 'source_at')))), phase='preview')
    durable_write(state / 'pending.xlsx', content)
    write_json(state / 'operation.json', op)
    seen[uid] = now.isoformat()
    save_progress()
    return op


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('operator', choices=('vodafone', 'digi'))
    args = parser.parse_args()
    now = dt.datetime.now(TZ)
    if now.weekday() >= 5 or not 10 <= now.hour <= 18:
        print('outside-import-hours')
        return
    config = read_json(Path(os.environ['MOBIUP_ACTIVATION_MAIL_CONFIG']))
    require(config['operator'] == args.operator and config['company'], 'operator-configuration-mismatch')
    for key in ('senders', 'forwarders'):
        config[key] = {value.casefold() for value in config.get(key, [])}
    require(config['senders'] and config['subject'], 'empty-sender-policy')
    config['subject'] = normalized(config['subject']).strip()
    state = Path(os.environ['STATE_DIRECTORY'])
    with (state / 'lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        op = read_json(state / 'operation.json')
        if op is None:
            op = scan(state, config, os.environ['RUNTIME_DIRECTORY'], now)
        if op is None:
            return
        client = Comenzi(config['application_url'], args.operator)
        deadline = time.monotonic() + 180
        while advance(state, client, args.operator, op):
            if time.monotonic() >= deadline:
                print('processing', flush=True)
                return
            time.sleep(10)


if __name__ == '__main__':
    os.umask(0o077)
    try:
        main()
    except Held as error:
        print('held=' + str(error), flush=True)
        raise SystemExit(2) from None
    except TransportError as error:
        print(str(error), flush=True)
        raise SystemExit(2) from None
    except Exception:
        print('held=worker-error', flush=True)
        raise SystemExit(2) from None
