import re
r=lambda p: open(p,encoding='utf-8').read()
def safe(js):
    return js.replace('</script','<\\/script').replace('<!--','<\\!--')
t=r('tools/thesis-fixer/template.html')
parts={'/*PDFLIB*/':r('node_modules/pdf-lib/dist/pdf-lib.min.js'),
 '/*PDFJS*/':r('node_modules/pdfjs-dist/legacy/build/pdf.min.js'),
 '/*PDFJSWORKER*/':r('node_modules/pdfjs-dist/legacy/build/pdf.worker.min.js'),
 '/*CORE*/':r('tools/thesis-fixer/core.js')}
for k,v in parts.items():
    print(k, len(v), 'script-close occurrences', v.count('</script'), v.count('<!--'))
    t=t.replace(k, safe(v),1)
open('public/thesis-fixer.html','w',encoding='utf-8').write(t)
print('built', len(t.encode())/1e6,'MB')
