const icons: Record<string, string> = {
  player: '<circle cx="12" cy="12" r="9"/><path fill="currentColor" stroke="none" d="m10 8 6 4-6 4Z"/>',
  library: '<path d="M4 4v16M8 6v14m4-14v14m4-14 4 14"/>',
  settings: '<path d="m9 3-1 3-3 1-2 3 2 2-1 3 2 3 3-1 2 3h3l1-3 3-1 2-3-2-2 1-3-2-3-3 1-2-3Z"/><circle cx="11.5" cy="11.5" r="2.7"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5m0-8h.01"/>',
  back: '<path d="m15 5-7 7 7 7"/>',
  chevron: '<path d="m9 5 7 7-7 7"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  previous: '<path d="M4 5v14m15 1L8 12l11-8Z"/>',
  next: '<path d="M20 5v14M5 4l11 8-11 8Z"/>',
  rewind: '<path d="M3 3v6h6M3 9a9 9 0 1 1 0 7"/>',
  forward: '<path d="M21 3v6h-6m6 0a9 9 0 1 0 0 7"/>',
  play: '<path fill="currentColor" stroke="none" d="M5 3.5a1 1 0 0 1 1.5-.9l14 8.5a1 1 0 0 1 0 1.8l-14 8.5a1 1 0 0 1-1.5-.9Z"/>',
  pause: '<path d="M8 5v14m8-14v14" stroke-width="4"/>',
  wave: '<path d="M3 10v4m4-7v10m5-13v16m5-13v10m4-7v4"/>',
  bookmark: '<path d="M6 20V6a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v14l-6-4Z"/>',
  list: '<path d="M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01"/>',
  moon: '<path d="M20 15A8.5 8.5 0 0 1 9 4a8.5 8.5 0 1 0 11 11Z"/>',
  archive: '<rect x="4" y="4" width="16" height="5" rx="1"/><path d="M5 9v10h14V9m-9 4h4"/>',
  trash: '<path d="M4 7h16M9 7V4h6v3m3 0-1 13H7L6 7m4 3v6m4-6v6"/>',
  activity: '<rect x="3" y="4" width="18" height="16" rx="3"/><path d="m3 13 5-3 4 5 4-6 5 3"/>',
  refresh: '<path d="M5 12a7 7 0 0 1 12-5l2 2m0-5v5h-5M19 12a7 7 0 0 1-12 5l-2-2m0 5v-5h5"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l-3 2"/>',
  device: '<rect x="6" y="3" width="12" height="18" rx="3"/><path d="M12 17h.01"/>',
  check: '<path d="m5 12 4 4 10-10"/>',
  book: '<path d="M12 6c-3-2-6-2-9-1v13c3-1 6-1 9 1 3-2 6-2 9-1V5c-3-1-6-1-9 1v13"/>',
  more: '<path d="M5 12h.01M12 12h.01M19 12h.01" stroke-width="3"/>',
};

export function icon(name: string) {
  return `<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">${icons[name]}</svg>`;
}

const topics = [
  { path: 'quiet', title: 'Quiet skipping', icon: 'wave', subtitle: 'How pause detection and presets work', body: [
    ['', 'Analysis finds pauses locally. Playback jumps when it reaches a detected pause.'],
    ['Off', 'Play every pause at its original length.'],
    ['Conservative', 'Skip very quiet pauses lasting at least 1.2 seconds. Leave about 0.30 seconds before the next sound.'],
    ['Balanced', 'Include more background noise and pauses lasting at least 0.9 seconds. Leave about 0.22 seconds before the next sound.'],
    ['Strong', 'Skip quiet pauses lasting at least 0.45 seconds. Leave about 0.12 seconds before the next sound. This can still shorten breaths and very soft speech. Choose a gentler level if you hear clipped speech.'],
    ['Custom', 'Choose how sensitive detection is, the shortest quiet pause to skip, and how much silence to retain before speech. Custom settings are saved per book and analyzed locally.'],
  ] },
  { path: 'analysis', title: 'Updating analysis', icon: 'refresh', subtitle: 'Reanalyze previously imported books', body: [
    ['', 'For a previously analysed book, choose Update pause analysis to enable the new Strong detection. Keep the app visible during analysis.'],
  ] },
  { path: 'time', title: 'Time remaining', icon: 'clock', subtitle: 'How listening time is calculated', body: [
    ['', 'Chapter position uses the original recording timeline. Remaining times account for playback speed and are estimates before quiet skipping. Books without chapter metadata show unavailable chapter times.'],
  ] },
  { path: 'device', title: 'On your device', icon: 'device', subtitle: 'Local storage and supported audio files' },
];

export function setupViews(onRoute: (route: string) => void) {
  const main = document.querySelector('main')!;
  for (const topic of topics) {
    const route = `about/${topic.path}`;
    document.querySelector('#information-topics')!.insertAdjacentHTML('beforeend',
      `<a class="row topic" href="#/${route}" data-row-icon="${topic.icon}"><span>${topic.title}<small>${topic.subtitle}</small></span></a>`);
    if (topic.body) {
      main.insertAdjacentHTML('beforeend', `<section data-route="${route}" data-title="${topic.title}" class="article" hidden>${
        topic.body.map(([heading, copy]) => `${heading ? `<h2>${heading}</h2>` : ''}<p>${copy}</p>`).join('')
      }</section>`);
    }
  }
  const views = new Map([...main.querySelectorAll<HTMLElement>('[data-route]')].map(view => [view.dataset.route!, view]));
  const navigation = document.querySelector<HTMLElement>('#navigation')!;
  for (const [route, view] of views) {
    if (view.dataset.title) {
      const parent = route.slice(0, route.lastIndexOf('/'));
      view.insertAdjacentHTML('afterbegin', `<header class="secondary-heading"><a href="#/${parent}" data-back aria-label="Back" data-icon="back"></a><h1>${view.dataset.title}</h1></header>`);
    }
    view.querySelector('h1')?.setAttribute('tabindex', '-1');
  }
  for (const control of document.querySelectorAll<HTMLElement>('[data-icon]')) {
    control.insertAdjacentHTML('afterbegin', icon(control.dataset.icon!));
  }
  for (const row of document.querySelectorAll<HTMLElement>('[data-row-icon]')) {
    if (row.dataset.rowIcon) row.insertAdjacentHTML('afterbegin', icon(row.dataset.rowIcon));
    row.insertAdjacentHTML('beforeend', icon('chevron'));
  }

  const openers = new Map<string, HTMLAnchorElement>();
  let activeRoute = '';
  function navigate() {
    const hash = location.hash.slice(2);
    const route = views.has(hash) ? hash : 'player';
    if (route === activeRoute) return;
    const previous = activeRoute;
    activeRoute = route;
    for (const [path, view] of views) view.hidden = path !== route;
    navigation.hidden = false;
    const primaryRoute = route.split('/')[0];
    for (const link of navigation.querySelectorAll('a')) {
      if (link.hash === `#/${primaryRoute}`) link.setAttribute('aria-current', route === primaryRoute ? 'page' : 'location');
      else link.removeAttribute('aria-current');
    }
    onRoute(route);
    if (previous) {
      const opener = openers.get(previous);
      const view = views.get(route)!;
      (opener?.isConnected && view.contains(opener) ? opener : view.querySelector('h1'))?.focus({ preventScroll: true });
      window.scrollTo(0, 0);
    }
  }
  function back() {
    const parent = activeRoute.slice(0, activeRoute.lastIndexOf('/'));
    if (history.state?.stillParent === parent) history.back();
    else {
      history.replaceState(null, '', `#/${parent}`);
      navigate();
    }
  }
  main.addEventListener('click', event => {
    const link = (event.target as Element).closest<HTMLAnchorElement>('a[href^="#/"]');
    if (!link || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    if (link.hasAttribute('data-back')) { back(); return; }
    const destination = link.hash.slice(2);
    if (destination === activeRoute) return;
    openers.set(destination, link);
    history.pushState({ stillParent: activeRoute }, '', link.hash);
    navigate();
  });
  window.addEventListener('hashchange', navigate);
  window.addEventListener('popstate', navigate);
  navigate();
  return { back };
}
