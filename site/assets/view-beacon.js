// R&D site page-view beacon, served from this site (no other origin's code runs here). Copied from
// the main website's own R&D beacon (#50). Sends this page's path and the referring
// site's host name to odin-labs.ai/api/rnd-hit/, which counts it as a cookieless Vercel Web Analytics event. No cookie,
// no storage, no identifier. Skipped when the browser signals Global Privacy Control or Do Not Track.
(() => {
  try {
    if (navigator.globalPrivacyControl === true || navigator.doNotTrack === '1') return;
    // The site moved from the legacy GitHub Pages origin (which now redirects) to its own host's root. The counter
    // keeps one series: on the research host the path is reported under /odin-rnd, as it was on the legacy origin.
    const research = location.origin === 'https://research.odin-labs.ai';
    if (!research && location.origin !== 'https://odin-labs-ai.github.io') return;
    const path = (research ? '/odin-rnd' : '') + location.pathname;
    if (!path.startsWith('/odin-rnd/')) return;
    let ref = '';
    try { const url = new URL(document.referrer); if (url.origin !== location.origin) ref = url.hostname; } catch { /* no referrer */ }
    const body = JSON.stringify({ path: path.slice(0, 160), ref });
    const url = 'https://odin-labs.ai/api/rnd-hit/';
    // fetch with credentials omitted, never sendBeacon: sendBeacon always sends cookies the browser holds for the
    // counter's site, and this beacon must carry nothing but the path and the referrer host. referrerPolicy
    // 'strict-origin', not 'no-referrer': for a no-cors POST the Fetch Standard sends `Origin: null` under no-referrer
    // (spec-following engines do), and the counter accepts only this site's real origin. strict-origin sends the
    // origin alone (no path) as Origin and Referer, which the body already names.
    fetch(url, { method: 'POST', body, keepalive: true, mode: 'no-cors', credentials: 'omit', referrerPolicy: 'strict-origin' }).catch(() => {});
  } catch { /* never break the page */ }
})();
