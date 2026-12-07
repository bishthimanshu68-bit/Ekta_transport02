"""Local-only ERP OCR adapter, no database access."""
import re
import os
# Conservative CPU setting; override before starting the service.
os.environ.setdefault("EKTA_OCR_THREADS", "2")
from fastapi import File, UploadFile, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from app_speed_test import app, read, extract, lightning_engine
import pymupdf
import numpy as np
from PIL import Image
import io
import threading
import time
import hashlib
import copy
from collections import OrderedDict
_POD_CACHE = OrderedDict()
_OCR_LOCK = threading.Lock()
from starlette.datastructures import UploadFile as MemoryUpload
from starlette.concurrency import run_in_threadpool
app.add_middleware(CORSMiddleware, allow_origin_regex=r'https?://(localhost|127\.0\.0\.1)(:\d+)?', allow_methods=['POST'], allow_headers=['*'])

def space_party_name(value):
    # Preserve letters and digits; only insert spaces. Unknown names remain editable.
    value = re.sub(r'(?<=[a-z])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])', ' ', value)
    words = ('REFRIGERATOR','APPLIANCES','INDUSTRIES','ELECTRONICS','TRANSPORT',
             'LOGISTICS','PRIVATE','LIMITED','FACTORY','TRADERS','ENTERPRISES',
             'HAIER','INDIA','JAIPUR','KHASRA','NOIDA','GREATER','PUNE','PVT','LTD',
             'HIL','SHOP','AKASH','GANGA','ROAD','SECTOR','NAGAR','MARKET','WAREHOUSE')
    pattern = '|'.join(sorted(words, key=len, reverse=True))
    def split_token(match):
        token = match.group()
        if len(token) < 5: return token
        # Only split a recognized suffix chain, preserving the unknown prefix.
        tail=[]; rest=token
        while rest:
            m=re.search(r'(?:'+pattern+r'|[0-9]+)$',rest,re.I)
            if not m: break
            tail.insert(0,m.group()); rest=rest[:m.start()]
        if rest and len(rest)<3: return token
        return ' '.join(([rest] if rest else [])+tail) if tail else token
    value = re.sub(r'(?i)SHOPNO\.', 'SHOP NO.', value)
    value = re.sub(r'[A-Za-z0-9]+', split_token, value)
    value = re.sub(r'(?i)(SHOP)\s*NO\s*\.\s*(?=\d)',r'\1 NO. ',value)
    value = re.sub(r'(?i)(TRADERS)(?=SHOP)',r'\1 ',value)
    value = re.sub(r'(?i)(?<=\d)(?=[A-Z]{3,})',' ',value)
    return re.sub(r'\s+', ' ', value).strip()

def classify(p):
    text=' '.join(x['text'] for x in p['lines']).upper()
    compact=re.sub(r'[^A-Z]','',text)
    return ('EKTATRANSPORT' in compact and 'LRNO' in compact and ('FREIGHTDETAIL' in compact or 'RECEIVERSACKNOWLEDGEMENT' in compact) and 'TAXINVOICE' not in compact)

@app.on_event('startup')
def preload_pod_model():
    started = time.perf_counter()
    lightning_engine()
    print('[POD OCR] model loaded', round(time.perf_counter()-started,3), 'seconds; CPU threads:', os.environ.get('EKTA_OCR_THREADS'), flush=True)

@app.post('/pod-read')
async def pod_read(file: UploadFile=File(...)):
    data = await file.read()
    if not data or len(data) > 25_000_000:
        raise HTTPException(413, 'File must be 1 byte to 25 MB')
    started = time.perf_counter()
    digest = hashlib.sha256(data).hexdigest()
    if digest in _POD_CACHE:
        result = copy.deepcopy(_POD_CACHE[digest])
        result['cached'] = True
        result['seconds'] = round(time.perf_counter()-started,3)
        print('[POD OCR] cache hit', result['seconds'], flush=True)
        return result
    if not data.startswith(b'%PDF'):
        result = await run_in_threadpool(read_image_locked, data, file.filename)
        pages = result['pages']; total = len(pages)
    else:
        pages, total = await run_in_threadpool(scan_pdf, data, file.filename)
    groups=[]
    for p in pages:
        if p.get('main_candidate', False) or classify(p) or not groups:
            candidates,_=extract([p]); fields={}
            for k,v in {'LR_NUMBER':'LR Number','LR_DATE':'LR Date','CONSIGNOR':'Consignor','CONSIGNEE':'Consignee','VEHICLE_TYPE':'Vehicle Size','QTY':'Quantity','INVOICE_NO':'Invoice Number','VEHICLE':'Vehicle Number','FROM':'From','TO':'To'}.items():
                entries=candidates.get(v,[])
                fields[k]=', '.join(dict.fromkeys(x['value'] for x in entries)) if k=='INVOICE_NO' else (entries[0]['value'] if entries else '')
            for key in ('CONSIGNOR', 'CONSIGNEE', 'FROM', 'TO'):
                fields[key] = space_party_name(fields[key])
                if key in ("FROM", "TO"):
                    fields[key] = fields[key].title()
            for line in p['lines']:
                m=re.search(r'GROSS\s*WEIGHT\s*(?:\(KGS?\))?\s*[: ]*([\d,]+)',line['text'],re.I)
                if m: fields['WEIGHT']=m.group(1).replace(',','')
            groups.append({'start':p['page'],'end':p['page'],'fields':fields,'uncertain':not classify(p) or not fields['LR_NUMBER']})
        else:
            groups[-1]['end']=p['page']
            if p.get('ambiguous_page'): groups[-1]['uncertain']=True
    result = {'groups':groups,'pages':total,'full_read_pages':[p['page'] for p in pages if p.get('full_read', True)], 'seconds':round(time.perf_counter()-started,3), 'cached':False, 'timing':[{'page':p['page'],'seconds':p.get('stage_seconds',p.get('seconds',0)), 'full_read':p.get('full_read',True), 'scan_mode':p.get('scan_mode','image')} for p in pages]}
    _POD_CACHE[digest] = copy.deepcopy(result)
    while len(_POD_CACHE)>5: _POD_CACHE.popitem(last=False)
    print('[POD OCR]', result['seconds'], 'seconds', result['timing'], flush=True)
    return result


def read_sync(data, filename):
    import asyncio
    return asyncio.run(read(MemoryUpload(io.BytesIO(data), filename=filename), 1.6, 'lightning'))


def scan_pdf(data, filename):
    with _OCR_LOCK:
        return scan_pdf_locked(data, filename)

def scan_pdf_locked(data, filename):
    pages = []
    with pymupdf.open(stream=data, filetype='pdf') as doc:
        if not 1 <= len(doc) <= 12:
            raise HTTPException(400, 'Maximum 12 pages')
        for i, page in enumerate(doc):
            # First page is always reviewed. Later pages get a cheap header check.
            page_start = time.perf_counter()
            scan_mode = "first_page"
            candidate = i == 0
            if not candidate:
                r = page.rect
                # Inspect only the document title strip first; retain the old
                # header scan for anything that cannot be confidently classified.
                title_clip = pymupdf.Rect(r.x0, r.y0, r.x1, r.y0 + r.height * .10)
                clip = pymupdf.Rect(r.x0, r.y0, r.x1, r.y0 + r.height * .36)
                def header_text(region, scale, limit):
                    pix = page.get_pixmap(matrix=pymupdf.Matrix(scale,scale), clip=region, alpha=False)
                    im = Image.frombytes('RGB', (pix.width,pix.height), pix.samples)
                    im.thumbnail((limit,limit), Image.Resampling.LANCZOS)
                    response, _ = lightning_engine()(np.asarray(im))
                    return ' '.join(str(x[1]) for x in response or [])
                def compact_text(text):
                    return re.sub(r'[^A-Z]', '', text.upper())
                text = page.get_text('text', clip=title_clip)
                if not text.strip():
                    text = header_text(title_clip, 1.25, 1000)
                quick = compact_text(text)
                if 'TAXINVOICE' in quick and 'EKTATRANSPORT' not in quick:
                    candidate = False
                    scan_mode = 'title_invoice'
                elif 'EKTATRANSPORT' in quick and 'TAXINVOICE' not in quick:
                    candidate = True
                    scan_mode = 'title_lr'
                else:
                    text = page.get_text('text', clip=clip)
                    if len(text.strip()) < 40:
                        text = header_text(clip, 1.25, 1200)
                    compact = compact_text(text)
                    # Unknown pages must be reviewed rather than silently skipped.
                    candidate = not ('TAXINVOICE' in compact and 'EKTATRANSPORT' not in compact)
                    scan_mode = 'fallback_header'
            if candidate:
                with pymupdf.open() as single:
                    single.insert_pdf(doc, from_page=i, to_page=i)
                    result = read_sync(single.tobytes(), filename)
                p = dict(result['pages'][0], page=i+1, full_read=True)
                p['main_candidate'] = i == 0 or classify(p)
                p['ambiguous_page'] = not p['main_candidate']
                pages.append(p)
            else:
                pages.append({'page':i+1,'lines':[], 'full_read':False})
            pages[-1]['scan_mode'] = scan_mode
            pages[-1]['stage_seconds'] = round(time.perf_counter()-page_start,3)
        return pages, len(doc)


def read_image_locked(data, filename):
    with _OCR_LOCK:
        return read_sync(data, filename)
