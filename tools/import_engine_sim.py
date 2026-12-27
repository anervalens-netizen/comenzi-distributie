#!/usr/bin/env python3
"""Read-only SIM previews and receipt-backed atomic activation publication."""
import contextlib,datetime,fcntl,hashlib,json,os,shutil,sqlite3,sys,time,uuid,zipfile,xml.etree.ElementTree as ET
from pathlib import Path
import activations
import activation_job
import activation_projection
import import_trace

NS='{http://schemas.openxmlformats.org/spreadsheetml/2006/main}'
publication_possible=False

class MailSourceRejected(ValueError):
 """The immutable workbook failed a deterministic mail preview check."""

def digest(path):
 with path.open('rb') as stream:return hashlib.file_digest(stream,'sha256').hexdigest()

def metadata_period(path,sheet_name='SIM'):
 # Metadata is optional, but a partial declaration is rejected.
 with zipfile.ZipFile(path) as z:
  activations.validate_workbook_inventory(z)
  book=ET.fromstring(z.read('xl/workbook.xml'))
  sheets=[s for s in book.findall(NS+'sheets/'+NS+'sheet') if s.get('name')==sheet_name]
  if len(sheets)!=1:raise ValueError('Source worksheet missing')
  rel_id=sheets[0].get('{http://schemas.openxmlformats.org/officeDocument/2006/relationships}id')
  rel=next((x for x in ET.fromstring(z.read('xl/_rels/workbook.xml.rels')) if x.get('Id')==rel_id),None)
  if rel is None or rel.get('TargetMode')=='External':raise ValueError('Invalid worksheet relationship')
  target=rel.get('Target','')
  if '..' in target.split('/'):raise ValueError('Invalid worksheet path')
  target=target.lstrip('/') if target.startswith('/') else 'xl/'+target
  cells={};wanted={}
  with z.open(target) as stream:
   for _,element in ET.iterparse(stream,events=('end',)):
    if element.tag!=NS+'row':continue
    n=int(element.get('r','0'))
    if n in (1,2):
     for cell in element:
      ref=cell.get('r')
      if ref not in ('A1','A2','B1','B2'):continue
      if cell.find(NS+'f') is not None:raise ValueError('Formula in metadata')
      if cell.get('t')=='s':
       value=cell.findtext(NS+'v');wanted.setdefault(int(value),[]).append(ref)
      else:cells[ref]=''.join(cell.itertext())
    element.clear()
    if n>=2:break
  if wanted:
   with z.open('xl/sharedStrings.xml') as stream:
    index=0
    for _,element in ET.iterparse(stream,events=('end',)):
     if element.tag==NS+'si':
      if index in wanted:
       for ref in wanted[index]:cells[ref]=''.join(element.itertext())
      element.clear();index+=1
      if index>max(wanted):break
  start=cells.get('A1')=='Data Start';end=cells.get('A2')=='Data Stop'
  if start!=end:raise ValueError('Incomplete period metadata')
  if not start:return None
  return datetime.date.fromisoformat(cells.get('B1','')).isoformat(),datetime.date.fromisoformat(cells.get('B2','')).isoformat()

def published(root):
 pointer=root/'current'
 if not pointer.is_symlink():raise ValueError('Current generation unavailable')
 current=pointer.resolve(strict=True)
 if current.parent!=(root/'generations').resolve() or not current.is_dir():raise ValueError('Invalid current generation')
 return current

def ro(path):return contextlib.closing(sqlite3.connect(path.resolve(strict=True).as_uri()+'?mode=ro',uri=True))

def environment(job, reconcile):
 kind=job['kind'];provider='digi' if kind.endswith('_digi') else 'vodafone'
 internal=kind.startswith('sim_sales_')
 base=Path(os.environ.get('MOBIUP_ACTIVATIONS_DIR') or os.environ['MOBIUP_DATA_DIR']).resolve(strict=True)
 root=(base/'digi' if provider=='digi' else base).resolve(strict=True)
 current=published(root);settings=Path(os.environ['MOBIUP_DATA_DIR']).resolve(strict=True)/'mobiup.sqlite'
 with ro(settings) as c:row=c.execute("SELECT value FROM settings WHERE key='distribution-rules-v1'").fetchone()
 if not row:raise ValueError('Missing distribution rules')
 rules=json.loads(row[0]);activation_projection.validate_rules(rules)
 aliases=None
 reference_digest=None
 use_reference=False
 with ro(current/'activations.sqlite') as c:
  providers={x[0] for x in c.execute('SELECT DISTINCT operator FROM activation_imports')}
  if providers and providers!={provider}:raise ValueError('Provider mismatch')
  if provider=='digi' and internal and not reconcile:
   alias_row=c.execute("SELECT value FROM activation_meta WHERE key='digi_site_aliases'").fetchone()
   if alias_row is None or alias_row[0]=='[]':
    kinds={record[0] for record in c.execute('SELECT DISTINCT source_kind FROM activation_imports')}
    use_reference='internal' not in kinds and (alias_row is None or 'operator' in kinds)
   if not use_reference:
    if alias_row is None:raise ValueError('Digi aliases unavailable')
    values=json.loads(alias_row[0]);aliases={(a,b):site for a,b,site in values}
    if len(aliases)!=len(values):raise ValueError('Ambiguous Digi aliases')
 if use_reference:
  with ro(published(base)/'activations.sqlite') as reference:
   aliases=activations.historical_site_aliases(reference)
  if not aliases:raise ValueError('Digi aliases unavailable')
  reference_digest=hashlib.sha256(json.dumps(sorted(aliases.items())).encode()).hexdigest()
 return provider,internal,root,current,settings,row[0],rules,aliases,reference_digest

def mail_report_disposition(db, source, company, rows):
 # The same immutable snapshot supplies the preview and publication check.
 # Compare by activation identity because larger totals can hide missing SIMs.
 if db.execute("SELECT 1 FROM activation_imports WHERE sha256=? AND status='complete' AND source_kind='operator' AND lower(company)=lower(?)",
               (source['sha256'],company)).fetchone():
  return 'duplicate'
 start,end,as_of=(source[k] for k in ('date_start','date_end','source_at'))
 if not rows or start[:7]!=end[:7] or start[-2:]!='01' or max(rows.values())!=end:
  return 'partial'
 # Bound the canonical comparison to this company's operator reports with overlapping coverage.
 previous=db.execute('''SELECT id,period_start,period_end,source_at FROM activation_imports
   WHERE status='complete' AND source_kind='operator' AND lower(company)=lower(?)
     AND period_end>=? AND period_start<=?
   ORDER BY period_end DESC,source_at DESC,id''',(company,start,end)).fetchall()
 if not previous:return 'eligible'
 cutoff=previous[0][2]
 if cutoff>end or max(item[3] for item in previous)>as_of:return 'older'
 if cutoff==end:return 'same-cutoff'
 canonical={}
 for ident,prior_start,_,observed_at in previous:
  if prior_start<start:return 'partial'
  observations=db.execute('SELECT serial,activation_date FROM activation_observations WHERE import_id=?',(ident,))
  for serial,day in observations:
   saved=canonical.get(serial)
   if saved is None or observed_at>saved[0]:
    canonical[serial]=(observed_at,{day})
   elif observed_at==saved[0]:
    saved[1].add(day)
 for serial,(_,days) in canonical.items():
  if len(days)!=1 or serial not in rows or rows[serial] not in days:return 'partial'
 return 'eligible'

def mail_report_rows(path,provider,company,start,end):
 rows={}
 for _,record in activations.versions.operator_records(path,activations.workbook,provider):
  serial,day,_,_=activations.versions.operator_values(record,provider,company)
  if serial in rows or not start<=day<=end:
   raise ValueError('Invalid mail report activation identities')
  rows[serial]=day
 return rows

def run(request,stage_only=False):
 global publication_possible
 publication_possible=False
 if stage_only:
  from business_import_stage import validate_private_stage
  validate_private_stage()
 job=request['job'];source=job['source'];action=request['action'];action_id=request['action_id']
 mail=job.get('channel')=='mail'
 rejection=MailSourceRejected if mail and action=='preview' else ValueError
 if str(uuid.UUID(job['id']))!=job['id'] or str(uuid.UUID(action_id))!=action_id:raise ValueError('Invalid operation ID')
 provider,internal,root,current,settings,raw_rules,rules,aliases,reference_digest=environment(job,request['mode']=='reconcile')
 if request['mode']=='reconcile':
  if action=='preview':return {'state':'not_committed'}
  with ro(current/'activations.sqlite') as c:row=c.execute('SELECT value FROM activation_meta WHERE key=?',('import_action_receipt:'+action_id,)).fetchone()
  if row:
   receipt=json.loads(row[0])
   if receipt.get('verified') is True and receipt.get('source_sha256')==source['sha256']:
    return {'state':'completed','receipt':receipt,'result':{'generation':receipt.get('generation'),'provider':provider}}
  return {'state':'uncertain','error':{'code':'reconciliation_required','message':'Rezultatul necesită verificare; importul nu a fost reluat.'}}
 start=datetime.date.fromisoformat(source['date_start']).isoformat();end=datetime.date.fromisoformat(source['date_end']).isoformat();source_at=datetime.date.fromisoformat(source['source_at']).isoformat()
 if start>end or end>source_at:raise ValueError('Invalid period')
 folder=Path(os.environ['MOBIUP_DATA_DIR']).resolve(strict=True)/'import-engine-spool'/job['id']
 if folder.is_symlink() or not folder.is_dir() or folder.parent.is_symlink():raise ValueError('Invalid source directory')
 suffix='.json.gz' if source['filename'].lower().endswith('.json.gz') else '.xlsx'
 path=folder/('source'+suffix)
 if path.is_symlink() or not path.is_file() or path.stat().st_size!=source['size'] or digest(path)!=source['sha256']:raise ValueError('Invalid frozen source')
 company='Vodafone' if job['kind']=='sim_activations_vodafone' else (job.get('payload') or {}).get('company','')
 if not internal and (not isinstance(company,str) or not company.strip() or company!=company.strip()):raise rejection('Missing company')
 if mail and (internal or suffix!='.xlsx'):raise rejection('Mail requires an operator workbook')
 try:
  if suffix=='.xlsx':
   period=metadata_period(path,'SIM' if internal else 'activari' if provider=='digi' else 'Detailed SIM')
   if period is not None and period!=(start,end):raise ValueError('Workbook period mismatch')
  if mail:rows=mail_report_rows(path,provider,company,start,end)
 except (ValueError,KeyError,zipfile.BadZipFile,ET.ParseError) as error:
  if rejection is MailSourceRejected:raise MailSourceRejected('Invalid immutable mail workbook') from error
  raise
 disposition=None
 if mail:
  with ro(current/'activations.sqlite') as c:disposition=mail_report_disposition(c,source,company,rows)
  if action=='commit' and disposition!='eligible':raise ValueError('Mail report is held by canonical coverage')
 if action=='preview':
  if mail and disposition!='eligible':
   return {'state':'ready','preview':{'mailDisposition':disposition,'provider':provider}}
  count=0;earliest=None;latest=None;issues=0;digi_serials=set()
  if internal:
   records=activations.workbook(path)
   for rownum,record in records:
    values=activations.normalized(record,source['sha256'],rownum,provider,aliases);movement=values[6]
    if movement and not start<=movement<=end:raise ValueError('Movement outside declared period')
    if movement:earliest=min(earliest or movement,movement);latest=max(latest or movement,movement)
    if json.loads(values[15]):issues+=1
    count+=1
  else:
   records=activations.versions.operator_records(path,activations.workbook,provider)
   for _,record in records:
    serial,observed,_,_=activations.versions.operator_values(record,provider,company)
    if provider=='digi':digi_serials.add(serial)
    if not start<=observed<=end:raise ValueError('Activation outside declared period')
    earliest=min(earliest or observed,observed);latest=max(latest or observed,observed);count+=1
  if not count:raise ValueError('Empty source')
  digi_reconciliation={'referenceAliasesSha256':reference_digest} if reference_digest is not None else {}
  with ro(current/'activations.sqlite') as c:
   prior=c.execute('SELECT source_kind,source_at,period_start,period_end,company FROM activation_imports WHERE sha256=? AND status=\'complete\'',(source['sha256'],)).fetchone()
   if provider=='digi' and not internal:
    sales_companies=[r[0] for r in c.execute("SELECT DISTINCT company FROM activation_movements WHERE provider='digi'")]
    bound_company=prior[4] if prior and prior[4].casefold()==company.casefold() else company
    resolved=activations.versions.canonical_digi_company(bound_company,sales_companies)
    known_imeis={r[0] for r in c.execute("SELECT DISTINCT imei FROM activation_effective_movements WHERE provider='digi' AND imei<>''")}
    matched=0;outside=0
    for serial in digi_serials:
     rows=c.execute("SELECT is_tr FROM activation_effective_movements INDEXED BY effective_imei WHERE company=? AND provider='digi' AND imei=?",(resolved,serial)).fetchall()
     if any(r[0]==1 for r in rows):matched+=1
     elif serial in known_imeis:outside+=1
    digi_reconciliation={'sourceCompany':company,'resolvedCompany':resolved,
                         'companyCaseNormalized':resolved!=company,
                         'distinctSIMs':len(digi_serials),'duplicateSourceRows':count-len(digi_serials),
                         'matchingTR':matched,'otherInternalChannel':outside,
                         'withoutExactInternalMatch':len(digi_serials)-matched-outside}
  provenance=('internal' if internal else 'operator',source_at,start,end,'' if internal else company)
  if prior and provider=='digi' and not internal and prior[4].casefold()==company.casefold():
   provenance=(*provenance[:4],prior[4])
  if prior and tuple(prior)!=provenance:raise rejection('Source provenance conflict')
  return {'state':'ready','preview':{'provider':provider,'sourceKind':provenance[0],'sourceAt':source_at,**({'company':company} if not internal else {}),**digi_reconciliation,**({'mailDisposition':disposition} if mail else {}),'rows':count,'rowsWithIssues':issues,'observedStart':earliest,'observedEnd':latest,'alreadyImported':bool(prior),'generation':current.name,'rulesSha256':hashlib.sha256(raw_rules.encode()).hexdigest()}}
 if action!='commit':raise ValueError('Invalid action')
 preview=job.get('preview') or {}
 if preview.get('provider')!=provider or preview.get('generation')!=current.name or preview.get('rulesSha256')!=hashlib.sha256(raw_rules.encode()).hexdigest():raise ValueError('Preview expired')
 if preview.get('referenceAliasesSha256')!=reference_digest:raise ValueError('Digi site reference changed; preview again')
 if provider=='digi' and not internal:
  with ro(current/'activations.sqlite') as c:
   existing=c.execute("SELECT company FROM activation_imports WHERE sha256=? AND status='complete'",(source['sha256'],)).fetchone()
   if existing and existing[0].casefold()==company.casefold():company=existing[0]
   resolved=activations.versions.canonical_digi_company(
    company,[r[0] for r in c.execute("SELECT DISTINCT company FROM activation_movements WHERE provider='digi'")])
  if preview.get('resolvedCompany')!=resolved or not isinstance(preview.get('distinctSIMs'),int) or preview['distinctSIMs']<1:raise ValueError('Digi company reconciliation preview missing or expired')
 auth=(job.get('payload') or {}).get('commit_authorization')
 if not isinstance(auth,dict) or auth.get('userId')!=job['actor']['id']:raise ValueError('Missing authorization')
 def before_stage(locked_current):
  if locked_current!=current:raise ValueError('Generation changed before staging')
  projected=2*sum((current/name).stat().st_size for name in ('activations.sqlite','activation-report.sqlite'))+3*path.stat().st_size
  if shutil.disk_usage(root).free<40*1024**3+projected:raise ValueError('Insufficient storage reserve')
 batch={'operator':provider,'files':[str(path)],'source_kind':'internal' if internal else 'operator','source_at':source_at,'period_start':start,'period_end':end,'company':'' if internal else company}
 if provider=='digi' and internal:batch['site_aliases']=aliases
 receipt={'verified':True,'effect':'published','action_id':action_id,'source_sha256':source['sha256'],'actor':job['actor'],'declared_period':{'start':start,'end':end},'source_at':source_at,'provider':provider,'source_kind':batch['source_kind']}
 if not internal:receipt['company']=company
 def before_publish(stage):
  receipt['generation']=stage.name
  with contextlib.closing(sqlite3.connect(stage/'activations.sqlite')) as c:
   item=c.execute("SELECT source_kind,source_at,period_start,period_end,company FROM activation_imports WHERE sha256=? AND status='complete'",(source['sha256'],)).fetchone()
   if item!=(batch['source_kind'],source_at,start,end,batch['company']):raise ValueError('Source provenance mismatch')
   if provider=='digi' and not internal:
    distinct=c.execute('SELECT COUNT(DISTINCT o.serial) FROM activation_observations o JOIN activation_imports i ON o.import_id=i.id WHERE i.sha256=?',(source['sha256'],)).fetchone()[0]
    if distinct!=preview['distinctSIMs']:raise ValueError('Digi imported distinct SIM count differs from certified preview')
    mismatched=c.execute("SELECT COUNT(*) FROM activation_observations o JOIN activation_imports i ON o.import_id=i.id WHERE i.sha256=? AND o.company NOT IN (?,?)",(source['sha256'],preview['resolvedCompany'],company if existing else preview['resolvedCompany'])).fetchone()[0]
    if mismatched:raise ValueError('Digi canonical sales company mismatch in staged ledger')
    reconciled=c.execute('''SELECT COUNT(DISTINCT o.serial) FROM activation_observations o
      JOIN activation_imports i ON i.id=o.import_id
      JOIN activation_facts f ON f.company=? AND f.provider=o.provider AND f.serial=o.serial
      WHERE i.sha256=? AND f.activation_date=o.activation_date''',(preview['resolvedCompany'],source['sha256'])).fetchone()[0]
    if reconciled!=preview['distinctSIMs']:
     raise ValueError('Digi activated SIM count is incomplete after reconciliation; publication refused')
   generation=c.execute("SELECT value FROM activation_meta WHERE key='generation'").fetchone()[0]
   c.execute('INSERT INTO activation_meta(key,value) VALUES(?,?)',('import_action_receipt:'+action_id,json.dumps(receipt,sort_keys=True,separators=(',',':'))));c.commit();c.execute('PRAGMA wal_checkpoint(TRUNCATE)')
  with ro(stage/'activation-report.sqlite') as report:
   # The staged report was structurally verified by the publishing job; the
   # published bytes are proved identical to the verified bytes below.
   if report.execute("SELECT value FROM report_meta WHERE key='sourceGeneration'").fetchone()[0]!=generation:raise ValueError('Invalid activation report')
   if provider=='digi' and not internal:
    report.execute('ATTACH DATABASE ? AS ledger',((stage/'activations.sqlite').resolve().as_uri()+'?mode=ro',))
    projected=report.execute('''SELECT COUNT(DISTINCT d.serial) FROM details d
      WHERE d.provider='digi' AND d.company=? AND d.serial IN
        (SELECT o.serial FROM ledger.activation_observations o JOIN ledger.activation_imports i ON i.id=o.import_id WHERE i.sha256=?)
      AND d.activation_date IS NOT NULL''',(preview['resolvedCompany'],source['sha256'])).fetchone()[0]
    if projected!=preview['distinctSIMs']:
     raise ValueError('Digi certified operator total differs from staged activation report; publication refused')
 @contextlib.contextmanager
 def guard(stage):
  global publication_possible
  if stage_only:
   # This pointer is confined to the validated disposable stage. No account
   # database or session copy is present here; PostgreSQL authorizes the real
   # publication before and after the same locked database transaction.
   from business_import_stage import validate_private_stage
   validate_private_stage()
   if published(root)!=current or digest(path)!=source['sha256']:raise ValueError('Private source or generation changed')
   with ro(settings) as db:
    fresh=db.execute("SELECT value FROM settings WHERE key='distribution-rules-v1'").fetchone()
    if not fresh or fresh[0]!=raw_rules:raise ValueError('Private rules changed')
   yield
   return
  with activation_job.authorized_publication(settings,auth) as db:
   if published(root)!=current or digest(path)!=source['sha256']:raise ValueError('Source or generation changed')
   fresh=db.execute("SELECT value FROM settings WHERE key='distribution-rules-v1'").fetchone()
   if not fresh or fresh[0]!=raw_rules:raise ValueError('Rules changed')
   valid=db.execute('''SELECT 1 FROM users u JOIN sessions s ON s.user_id=u.id WHERE u.id=? AND u.role='manager' AND u.active=1 AND u.must_change_password=0 AND u.profile_revision=? AND u.manager_scope='global' AND s.token_hash=? AND s.expires_at>?''',(auth.get('userId'),auth.get('profileVersion'),auth.get('tokenHash'),int(time.time()*1000))).fetchone()
   if not valid:raise PermissionError('Authorization expired')
   publication_possible=True
   yield
 # Share the admission lock with HTTP uploads so their growth cannot race the
 # staged-generation reserve calculation. The engine serializes other jobs.
 admission_fd=os.open(folder.parent/'.admission.lock',os.O_CREAT|os.O_RDWR|os.O_NOFOLLOW,0o600)
 with os.fdopen(admission_fd,'a') as admission:
  fcntl.flock(admission,fcntl.LOCK_EX)
  with import_trace.phase('publish-job'):
   changes=None
   if stage_only and provider=='vodafone':
    from sim_changes import Changes
    # A legacy schema migration can write before recording begins.
    # Keep exhaustive comparison for that path.
    with ro(current/'activations.sqlite') as check:
     if check.execute("SELECT value FROM activation_meta WHERE key='schema_version'").fetchone()==('3',):
      changes=Changes(*validate_private_stage())
   result=activation_job.run_job(root,[batch],rules,before_publish=before_publish,publication_guard=guard,before_stage=before_stage,changes=changes)
 active=published(root)
 if active.name!=result['generation']:raise ValueError('Published generation changed before readback')
 with ro(active/'activations.sqlite') as ledger:
  saved=ledger.execute('SELECT value FROM activation_meta WHERE key=?',('import_action_receipt:'+action_id,)).fetchone()
  generation=ledger.execute("SELECT value FROM activation_meta WHERE key='generation'").fetchone()
 if not saved or json.loads(saved[0])!=receipt or not generation:raise ValueError('Published receipt missing')
 with ro(active/'activation-report.sqlite') as report:
  report_generation=report.execute("SELECT value FROM report_meta WHERE key='sourceGeneration'").fetchone()
  if not report_generation or report_generation[0]!=generation[0]:raise ValueError('Published report mismatch')
 # The published report must be byte-identical to the report verified before
 # the pointer moved; a digest is cheaper and stronger than a second scan.
 if activations.digest(active/'activation-report.sqlite')!=result['report'].get('sha256'):raise ValueError('Published report mismatch')
 if changes:changes.seal(active)
 return {'state':'completed','receipt':json.loads(saved[0]),'result':{'generation':active.name,'provider':provider}}

if __name__=='__main__':
 import signal
 def deadline(signum,frame):
  raise TimeoutError('Import processing deadline exceeded')
 signal.signal(signal.SIGTERM,deadline)
 value=None
 try:
  value=json.load(sys.stdin)
  with contextlib.redirect_stdout(sys.stderr):out=run(value)
  print(json.dumps(out,ensure_ascii=False,separators=(',',':')))
  import_trace.dump()
 except Exception as error:
  print(str(error),file=sys.stderr)
  rejected=isinstance(value,dict) and value.get('mode')=='execute' and not publication_possible
  print(json.dumps({'state':'failed' if rejected else 'uncertain','error':{'code':'validation_failed' if rejected else 'execution_uncertain','message':'Fișierul, perioada sau drepturile nu au putut fi validate.' if rejected else 'Rezultatul necesită verificare; importul nu a fost reluat.'}}))
