/*
 * Thesis PDF Fixer — core logic.
 * Edits ONLY the tag tree (structure elements) and nothing that is drawn on a page.
 * Page content streams, fonts, images and layout are never read for writing or modified.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory;
  else root.ThesisFixerCore = factory;
})(typeof self !== 'undefined' ? self : this, function (PDFLib, pdfjsLib) {
  'use strict';
  const { PDFDocument, PDFName, PDFDict, PDFArray, PDFRef, PDFNumber, PDFString, PDFHexString, PDFRawStream } = PDFLib;

  const STD = new Set(('Document DocumentFragment Part Art Sect Div BlockQuote Caption TOC TOCI Index NonStruct Private ' +
    'Aside Title FENote Sub P H H1 H2 H3 H4 H5 H6 H7 H8 H9 H10 L LI Lbl LBody Table TR TH TD THead TBody TFoot ' +
    'Span Quote Note Reference BibEntry Code Link Annot Ruby RB RT RP Warichu WT WP Figure Formula Form Em Strong Artifact').split(' '));
  const STD_NS_URIS = new Set(['http://iso.org/pdf/ssn', 'http://iso.org/pdf2/ssn']);

  const nm = (n) => (n instanceof PDFName ? n.decodeText() : null);
  const str = (s) => (s instanceof PDFString || s instanceof PDFHexString ? s.decodeText() : null);

  async function open(bytes, opts = {}) {
    const origHeader = String.fromCharCode(...bytes.slice(0, 8));
    let doc;
    try {
      doc = await PDFDocument.load(bytes, { updateMetadata: false, ignoreEncryption: false });
    } catch (e) {
      if (/encrypt/i.test(String(e && e.message))) throw new Error('This PDF is encrypted or password-protected. Remove the protection first, then try again.');
      throw new Error('Could not read this PDF: ' + (e && e.message ? e.message : e));
    }
    const ctx = doc.context;
    const L = (o) => (o instanceof PDFRef ? ctx.lookup(o) : o);
    const catalog = doc.catalog;
    // Linearized files keep /Info in a trailer pdf-lib may skip; recover it so it is not dropped on save.
    if (!ctx.trailerInfo.Info) {
      const latin = new TextDecoder('latin1').decode(bytes);
      const re = /\/Info\s+(\d+)\s+(\d+)\s+R/g; let m, last = null;
      while ((m = re.exec(latin))) last = m;
      if (last) { const ref = PDFRef.of(+last[1], +last[2]); if (ctx.lookup(ref) instanceof PDFDict) ctx.trailerInfo.Info = ref; }
    }
    const pages = doc.getPages();
    const pageIndexByRef = new Map(pages.map((p, i) => [p.ref.toString(), i]));

    // Text by marked-content id, via pdf.js (read-only)
    const textByMC = new Map(); // "pageIndex:mcid" -> text
    const pageTexts = [];
    let pageLabels = null;
    if (pdfjsLib) {
      const task = pdfjsLib.getDocument({ data: bytes.slice(0), isEvalSupported: false, disableFontFace: true, useSystemFonts: false, verbosity: 0 });
      const pjs = await task.promise;
      try { pageLabels = await pjs.getPageLabels(); } catch (e) { pageLabels = null; }
      for (let i = 0; i < pjs.numPages; i++) {
        const page = await pjs.getPage(i + 1);
        const tc = await page.getTextContent({ includeMarkedContent: true });
        const stack = [];
        let all = '';
        for (const it of tc.items) {
          if (it.type === 'beginMarkedContentProps' || it.type === 'beginMarkedContent') {
            const m = it.id ? /_mc(\d+)$/.exec(it.id) : null;
            stack.push(m ? +m[1] : null);
          } else if (it.type === 'endMarkedContent') {
            stack.pop();
          } else if (typeof it.str === 'string') {
            const t = it.str + (it.hasEOL ? ' ' : '');
            all += t;
            let mcid = null;
            for (let k = stack.length - 1; k >= 0; k--) if (stack[k] !== null) { mcid = stack[k]; break; }
            if (mcid !== null) {
              const key = i + ':' + mcid;
              textByMC.set(key, (textByMC.get(key) || '') + t);
            }
          }
        }
        pageTexts.push(all);
        if (opts.onProgress) opts.onProgress((i + 1) / pjs.numPages);
      }
      await pjs.destroy();
    }
    const pageName = (i) => {
      const lab = pageLabels && pageLabels[i];
      return lab && lab !== String(i + 1) ? `PDF page ${i + 1} (printed “${lab}”)` : `PDF page ${i + 1}`;
    };

    // ---- structure tree ----
    const str_root = L(catalog.get(PDFName.of('StructTreeRoot')));
    const markInfo = L(catalog.get(PDFName.of('MarkInfo')));
    const tagged = str_root instanceof PDFDict;
    const roleMap = new Map();
    let pdf2NsRef = null;
    if (tagged) {
      const rm = L(str_root.get(PDFName.of('RoleMap')));
      if (rm instanceof PDFDict) for (const [k, v] of rm.entries()) { const t = nm(L(v)); if (t) roleMap.set(k.decodeText(), t); }
      const nss = L(str_root.get(PDFName.of('Namespaces')));
      if (nss instanceof PDFArray) for (let i = 0; i < nss.size(); i++) {
        const r = nss.get(i); const d = L(r);
        if (d instanceof PDFDict && str(L(d.get(PDFName.of('NS')))) === 'http://iso.org/pdf2/ssn') pdf2NsRef = r;
      }
    }
    const nsURI = (ns) => { const d = L(ns); return d instanceof PDFDict ? str(L(d.get(PDFName.of('NS')))) : null; };
    function resolve(S, ns) {
      for (let step = 0; step < 12; step++) {
        if (ns && STD_NS_URIS.has(nsURI(ns))) return S;
        let mapped = false;
        if (ns) {
          const d = L(ns);
          const rmn = d instanceof PDFDict ? L(d.get(PDFName.of('RoleMapNS'))) : null;
          if (rmn instanceof PDFDict) {
            const v = L(rmn.get(PDFName.of(S)));
            if (v instanceof PDFArray) { S = nm(L(v.get(0))) || S; ns = v.get(1); mapped = true; }
            else if (v instanceof PDFName) { S = nm(v); ns = null; mapped = true; }
          }
        }
        if (!mapped) {
          if (!ns && STD.has(S) && !roleMap.has(S)) return S;
          if (roleMap.has(S) && roleMap.get(S) !== S) { S = roleMap.get(S); ns = null; mapped = true; }
        }
        if (!mapped) return S;
      }
      return S;
    }

    const elems = [];
    const seen = new Set();
    function build(dict, parent, inheritedPg) {
      const rec = { dict, parent, kids: [], mcrs: [], order: [], S: nm(L(dict.get(PDFName.of('S')))) || '?' };
      rec.std = resolve(rec.S, dict.get(PDFName.of('NS')));
      const pg = dict.get(PDFName.of('Pg')) || inheritedPg;
      rec.pg = pg;
      elems.push(rec);
      let K = dict.get(PDFName.of('K'));
      const items = [];
      const KL = L(K);
      if (KL instanceof PDFArray) for (let i = 0; i < KL.size(); i++) items.push(KL.get(i)); else if (K !== undefined) items.push(K);
      for (const it of items) {
        const o = L(it);
        if (o instanceof PDFNumber) { const m = { pg, mcid: o.asNumber() }; rec.mcrs.push(m); rec.order.push(m); continue; }
        if (!(o instanceof PDFDict)) continue;
        const type = nm(L(o.get(PDFName.of('Type'))));
        if (type === 'MCR') { const m = L(o.get(PDFName.of('MCID'))); if (m instanceof PDFNumber) { const mm = { pg: o.get(PDFName.of('Pg')) || pg, mcid: m.asNumber() }; rec.mcrs.push(mm); rec.order.push(mm); } continue; }
        if (type === 'OBJR') continue;
        if (!o.get(PDFName.of('S'))) continue;
        if (it instanceof PDFRef) { if (seen.has(it.toString())) continue; seen.add(it.toString()); }
        { const kr = build(o, rec, pg); rec.kids.push(kr); rec.order.push(kr); }
      }
      return rec;
    }
    let rootRec = null;
    if (tagged) {
      rootRec = { dict: str_root, parent: null, kids: [], mcrs: [], S: 'StructTreeRoot', std: 'StructTreeRoot' };
      const K = str_root.get(PDFName.of('K'));
      const KL = L(K); const items = [];
      if (KL instanceof PDFArray) for (let i = 0; i < KL.size(); i++) items.push(KL.get(i)); else if (K) items.push(K);
      for (const it of items) { const o = L(it); if (o instanceof PDFDict && o.get(PDFName.of('S'))) { if (it instanceof PDFRef) seen.add(it.toString()); rootRec.kids.push(build(o, rootRec, undefined)); } }
    }

    const pageOf = (rec) => {
      if (rec.mcrs.length) { const r = rec.mcrs[0].pg; if (r) return pageIndexByRef.get(r.toString()); }
      for (const k of rec.kids) { const p = pageOf(k); if (p !== undefined) return p; }
      if (rec.pg) return pageIndexByRef.get(rec.pg.toString());
      return undefined;
    };
    const textOf = (rec) => {
      let t = '';
      for (const x of rec.order || rec.kids) {
        let piece = '';
        if (x.dict) piece = textOf(x);
        else { const p = x.pg ? pageIndexByRef.get(x.pg.toString()) : undefined; if (p !== undefined) piece = textByMC.get(p + ':' + x.mcid) || ''; }
        if (!piece) continue;
        if (t && !/[\s(\[{\/-]$/.test(t) && !/^[\s)\]},.;:!?%\/-]/.test(piece)) t += ' ';
        t += piece;
      }
      return t.replace(/\s+/g, ' ').trim();
    };
    const label = (rec) => { const p = pageOf(rec); return p === undefined ? 'unknown page' : pageName(p); };

    // ---- findings ----
    const lblToFix = elems.filter((r) => r.std === 'Lbl' && r.parent && r.parent.std !== 'LI');
    const lblByParent = {};
    for (const r of lblToFix) lblByParent[r.parent.std] = (lblByParent[r.parent.std] || 0) + 1;

    const otherListIssues = [];
    for (const r of elems) {
      const ps = r.parent ? r.parent.std : null;
      if (r.std === 'LI' && ps !== 'L') otherListIssues.push(`List item (LI) not inside a list, ${label(r)}`);
      if (r.std === 'LBody' && ps !== 'LI') otherListIssues.push(`List body (LBody) not inside a list item, ${label(r)}`);
      if (r.std === 'L') for (const k of r.kids) if (!['LI', 'Caption', 'L'].includes(k.std)) otherListIssues.push(`List contains a ${k.std} tag where a list item belongs, ${label(r)}`);
    }

    const getAttrDicts = (d) => {
      const A = L(d.get(PDFName.of('A')));
      if (A instanceof PDFDict) return [A];
      if (A instanceof PDFArray) { const out = []; for (let i = 0; i < A.size(); i++) { const x = L(A.get(i)); if (x instanceof PDFDict) out.push(x); } return out; }
      return [];
    };
    const tables = [];
    let ti = 0;
    for (const r of elems) {
      if (r.std !== 'Table') continue;
      ti++;
      let summary = null;
      for (const a of getAttrDicts(r.dict)) { const s = str(L(a.get(PDFName.of('Summary')))); if (s) summary = s; }
      let cap = r.kids.find((k) => k.std === 'Caption');
      for (let anc = r.parent, depth = 0; !cap && anc && depth < 4; anc = anc.parent, depth++) {
        cap = anc.kids.find((k) => k.std === 'Caption');
      }
      const rows = [];
      (function collectRows(x) { for (const k of x.kids) { if (k.std === 'TR') rows.push(k); else if (['THead', 'TBody', 'TFoot'].includes(k.std)) collectRows(k); } })(r);
      let headerRow = rows.find((row) => row.kids.some((c) => c.std === 'TH')) || rows[0];
      const headers = headerRow ? headerRow.kids.filter((c) => c.std === 'TH' || c.std === 'TD').map(textOf) : [];
      const hasTH = elems.some((e) => e.std === 'TH' && (function up(x) { while (x) { if (x === r) return true; x = x.parent; } return false; })(e));
      const captionText = cap ? textOf(cap) : '';
      const auto = autoSummary(captionText, headers, rows.length);
      tables.push({ index: ti, rec: r, page: label(r), caption: captionText, headers, rows: rows.length, summary, hasTH, auto });
    }

    const report = [];
    const add = (level, title, detail, items) => report.push({ level, title, detail, items: items || [] });

    if (!tagged || !(markInfo instanceof PDFDict && L(markInfo.get(PDFName.of('Marked'))) && L(markInfo.get(PDFName.of('Marked'))).toString() === 'true'))
      add(tagged ? 'warn' : 'error', tagged ? 'The file says it isn’t tagged (MarkInfo) but it has tags' : 'This PDF has no tags',
        tagged ? 'Checkers may treat it as untagged.' : 'Nothing can be repaired automatically. The author needs to re-export with tagging turned on (for LaTeX: \\DocumentMetadata{tagging=on}).');

    // metadata
    const info = L(doc.context.trailerInfo.Info);
    const infoTitle = info instanceof PDFDict ? str(L(info.get(PDFName.of('Title')))) : null;
    const infoAuthor = info instanceof PDFDict ? str(L(info.get(PDFName.of('Author')))) : null;
    let xmpTitle = null, xmpAuthor = null;
    try {
      const md = L(catalog.get(PDFName.of('Metadata')));
      if (md instanceof PDFRawStream) {
        const bytesX = PDFLib.decodePDFRawStream ? PDFLib.decodePDFRawStream(md).decode() : md.getContents();
        const xml = new TextDecoder('utf-8').decode(bytesX);
        const t = /<dc:title>[\s\S]*?<rdf:li[^>]*>([\s\S]*?)<\/rdf:li>/.exec(xml); if (t) xmpTitle = t[1].trim();
        const a = /<dc:creator>[\s\S]*?<rdf:li[^>]*>([\s\S]*?)<\/rdf:li>/.exec(xml); if (a) xmpAuthor = a[1].trim();
      }
    } catch (e) { /* ignore */ }
    const title = xmpTitle || infoTitle;
    const author = xmpAuthor || infoAuthor;
    const placeholderTitle = /^(|the title|title|untitled( document)?|thesis title|your title|document|.*\.(tex|dvi|pdf|docx?))$/i;
    const placeholderAuthor = /^(|an author|author|your name|name|user|admin)$/i;
    if (!title || placeholderTitle.test(title.trim()))
      add('warn', 'Document title is missing or a placeholder', `The title is “${title || '(none)'}”. Screen readers announce it when the file opens. Fix in LaTeX with \\hypersetup{pdftitle={…}}, or in Acrobat under File › Properties.`);
    if (!author || placeholderAuthor.test(author.trim()))
      add('warn', 'Document author is missing or a placeholder', `The author is “${author || '(none)'}”. Fix in LaTeX with \\hypersetup{pdfauthor={…}}, or in Acrobat under File › Properties.`);
    const vp = L(catalog.get(PDFName.of('ViewerPreferences')));
    const ddt = vp instanceof PDFDict ? L(vp.get(PDFName.of('DisplayDocTitle'))) : null;
    if (!(ddt && ddt.toString() === 'true')) add('info', 'The window title shows the file name instead of the document title', 'Acrobat check: “Title”. Fix with \\hypersetup{pdfdisplaydoctitle=true} or in Acrobat under File › Properties › Initial View.');
    if (!L(catalog.get(PDFName.of('Lang')))) add('warn', 'No document language is set', 'Fix in LaTeX with \\DocumentMetadata{lang=en-US}, or in Acrobat under File › Properties › Advanced.');

    // headings
    const heads = elems.filter((r) => /^H[1-6]$/.test(r.std)).map((r) => ({ lvl: +r.std[1], t: str(L(r.dict.get(PDFName.of('T')))) || textOf(r) || '(untitled)', p: label(r) }));
    const headIssues = [];
    if (heads.length && heads[0].lvl !== 1) headIssues.push(`The first heading is H${heads[0].lvl} (“${trim(heads[0].t)}”, ${heads[0].p}). It should be H1.`);
    for (let i = 1; i < heads.length; i++) if (heads[i].lvl > heads[i - 1].lvl + 1) headIssues.push(`H${heads[i - 1].lvl} → H${heads[i].lvl} skips a level at “${trim(heads[i].t)}”, ${heads[i].p}`);
    if (headIssues.length) add('warn', 'Headings are out of order', 'Checkers report this as “heading nesting” or content being out of order. It needs a fix in the LaTeX source, or in Acrobat’s Tags panel.', headIssues);

    // figures
    const figIssues = [];
    for (const r of elems.filter((x) => x.std === 'Figure')) {
      const alt = str(L(r.dict.get(PDFName.of('Alt')))); const at = str(L(r.dict.get(PDFName.of('ActualText'))));
      if (!alt && !at) figIssues.push(`Figure with no alternate text, ${label(r)}`);
      else if (alt && (/\.(png|jpe?g|pdf|eps|svg|gif|tiff?)\b/i.test(alt) || /^[\w.\-]+\/[\w.\-\/ ]+$/.test(alt))) figIssues.push(`Alt text is a file name (“${trim(alt)}”), ${label(r)}`);
      else if (alt && /\$|\\[a-zA-Z]+/.test(alt)) figIssues.push(`Alt text contains raw LaTeX (“${trim(alt)}”), ${label(r)}`);
    }
    if (figIssues.length) add('warn', 'Figure descriptions need attention', 'Fix with alt={…} in \\includegraphics, or in Acrobat under Accessibility › Set Alternate Text.', figIssues);

    // tables w/o headers
    const noTH = tables.filter((t) => !t.hasTH);
    if (noTH.length) add('warn', 'Tables with no header cells', 'Checkers expect at least one row of header (TH) cells.', noTH.map((t) => `Table ${t.index}, ${t.page}`));

    // links / tab order
    let linkNoContents = 0, tabsBad = 0;
    pages.forEach((p) => {
      const annots = L(p.node.get(PDFName.of('Annots')));
      let hasAnnot = false;
      if (annots instanceof PDFArray) for (let i = 0; i < annots.size(); i++) {
        const a = L(annots.get(i)); if (!(a instanceof PDFDict)) continue; hasAnnot = true;
        if (nm(L(a.get(PDFName.of('Subtype')))) === 'Link' && !L(a.get(PDFName.of('Contents')))) linkNoContents++;
      }
      if (hasAnnot && nm(L(p.node.get(PDFName.of('Tabs')))) !== 'S') tabsBad++;
    });
    if (linkNoContents) add('info', `${linkNoContents} link${linkNoContents > 1 ? 's have' : ' has'} no description`, 'PDF/UA expects each link to carry a short description. Acrobat’s Full Check usually still passes this.');
    if (tabsBad) add('warn', `Tab order isn’t set to follow the tags on ${tabsBad} page${tabsBad > 1 ? 's' : ''}`, 'Acrobat check: “Tab order”. Fix in Acrobat under Page Thumbnails › Page Properties › Tab Order › Use Document Structure.');

    if (otherListIssues.length) add('warn', 'Other list-structure problems (not fixed automatically)', 'These need fixing in the source document or in Acrobat’s Tags panel.', otherListIssues.slice(0, 30));

    // broken refs
    const qq = []; pageTexts.forEach((t, i) => { if (/\?\?/.test(t)) qq.push(pageName(i)); });
    if (qq.length) add('warn', 'Possible broken cross-references (“??”)', 'LaTeX prints “??” when a \\ref or \\cite target can’t be found. Recompile the source, or check the label name.', qq);

    // ---- actions ----
    function applyListFix() {
      for (const r of lblToFix) {
        r.dict.set(PDFName.of('S'), PDFName.of('Span'));
        if (r.dict.get(PDFName.of('NS'))) { if (pdf2NsRef) r.dict.set(PDFName.of('NS'), pdf2NsRef); else r.dict.delete(PDFName.of('NS')); }
        r.std = 'Span';
      }
      return lblToFix.length;
    }
    function setTableSummary(t, text) {
      const d = t.rec.dict; const k = PDFName.of('A');
      const A = d.get(k); const AL = L(A);
      const tableAttr = (x) => x instanceof PDFDict && nm(L(x.get(PDFName.of('O')))) === 'Table';
      if (AL instanceof PDFDict && tableAttr(AL)) { AL.set(PDFName.of('Summary'), PDFHexString.fromText(text)); }
      else if (AL instanceof PDFArray) {
        let found = null; for (let i = 0; i < AL.size(); i++) { const x = L(AL.get(i)); if (tableAttr(x)) found = x; }
        if (found) found.set(PDFName.of('Summary'), PDFHexString.fromText(text));
        else AL.push(ctx.obj({ O: 'Table', Summary: PDFHexString.fromText(text) }));
      } else {
        const nd = ctx.obj({ O: 'Table' }); nd.set(PDFName.of('Summary'), PDFHexString.fromText(text));
        if (AL instanceof PDFDict) d.set(k, ctx.obj([A, nd])); else d.set(k, nd);
      }
      t.summary = text;
    }
    async function save() {
      const out = await doc.save({ useObjectStreams: true, updateFieldAppearances: false, addDefaultPage: false });
      // pdf-lib's object-stream writer hard-codes "%PDF-1.7"; restore the original version (same byte length, no offsets move).
      const want = /^%PDF-(\d\.\d)/.exec(origHeader), got = /^%PDF-(\d\.\d)/.exec(String.fromCharCode(...out.slice(0, 8)));
      if (want && got && want[1] !== got[1]) for (let i = 0; i < 8; i++) out[i] = origHeader.charCodeAt(i);
      return out;
    }

    return {
      pageCount: pages.length, tagged, title, author,
      lbl: { count: lblToFix.length, byParent: lblByParent },
      tables, report, applyListFix, setTableSummary, save,
      pdfVersion: doc.context.header ? doc.context.header.toString().trim() : null,
    };
  }

  function trim(s, n = 70) { s = String(s || ''); return s.length > n ? s.slice(0, n - 1) + '…' : s; }
  function autoSummary(caption, headers, nrows) {
    const cap = (caption || '').replace(/^Table\s+[\dA-Z.\-]+\s*:?\s*/i, '').trim().replace(/\.$/, '');
    const hs = headers.filter(Boolean);
    let s = cap ? cap + '.' : `Table with ${Math.max(nrows - 1, 0)} data rows.`;
    if (hs.length) s += ` Columns: ${hs.join(', ')}.`;
    if (cap && nrows > 1) s += ` ${nrows - 1} data rows.`;
    return s;
  }

  return { open };
});
