// This function is embedded verbatim and hash-pinned by the shell build.
// The installed native host accepts only its own verified pages, not srcdoc.
// No caller data may be interpreted in the phone page or a same-origin frame.
export function startProgramFrame() {
  if (self === top || parent !== top || self.origin !== 'null' ||
      location.href !== 'vvoice-h5://app/index.html?program') return;
  const guard = document.createElement('meta');
  guard.httpEquiv = 'Content-Security-Policy';
  guard.content = "default-src 'none'; script-src 'unsafe-eval'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; base-uri 'none'; form-action 'none'; frame-src 'none'; connect-src 'none'; worker-src 'none'";
  document.head.append(guard);
  addEventListener('load', () => {
    document.body.replaceChildren();
    document.body.removeAttribute('class');
    // The only launcher is the trusted phone page. Keep links inside
    // the offline program, even when the native host handles web links.
    addEventListener('click',e=>{
      if(e.target.closest?.('a[href],area[href]')) e.preventDefault();
    },true);
    const mount = event => {
      if (event.source !== parent || event.data?.type !== 'program' ||
          typeof event.data.source !== 'string') return;
      removeEventListener('message', mount);
      // The opaque sandbox can run local scripts and has no network, native
      // commands or storage. Inline script permission stays off in the shell.
      const fragment = document.createElement('template');
      fragment.innerHTML = event.data.source;
      const scripts = [...fragment.content.querySelectorAll('script:not([src])')]
        .filter(node => !node.type || /^(application|text)\/javascript$/i.test(node.type));
      for (const element of fragment.content.querySelectorAll('*')) {
        for (const {name,value} of [...element.attributes]) {
          if (!name.startsWith('on') || !(name in element)) continue;
          element.removeAttribute(name);
          element[name] = new Function('event', value);
        }
      }
      document.body.replaceChildren(fragment.content);
      for (const script of scripts) {
        try { (0,eval)(script.textContent); }
        catch (error) { dispatchEvent(new ErrorEvent('error',{message:error.message})); }
      }
      document.dispatchEvent(new Event('DOMContentLoaded',{bubbles:true}));
      dispatchEvent(new Event('load'));
    };
    addEventListener('message',mount);
    parent.postMessage({type:'program-ready'},'*');
  }, {once:true});
}
