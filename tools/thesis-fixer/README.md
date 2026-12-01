# Thesis PDF Fixer

Source for `public/thesis-fixer.html` (served at https://rshibak.com/thesis-fixer, opened by the "Z" button).
It is one self-contained page: pdf-lib, pdf.js and `core.js` are inlined so it works offline and
nothing is ever uploaded. It only edits PDF tags (stray `Lbl` → `Span`, optional table `Summary`).

Rebuild after editing `core.js` or `template.html` (run from the repo root):

```sh
npm i --no-save pdf-lib@1.17.1 pdfjs-dist@3.11.174
python3 tools/thesis-fixer/build.py
```
