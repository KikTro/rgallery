const IMAGE_EXT_RE = /\.(jpe?g|png|webp)$/i;
const MAX_SCAN_DEPTH = 3;

const galleryEl = document.getElementById('gallery');
const countEl = document.getElementById('photo-count');
const emptyEl = document.getElementById('empty-state');
const emptyMessageEl = document.getElementById('empty-message');
const pickFolderBtn = document.getElementById('pick-folder-btn');
const pickFolderInput = document.getElementById('pick-folder-input');

const lightboxEl = document.getElementById('lightbox');
const lightboxImg = document.getElementById('lightbox-img');
const lightboxCaption = document.getElementById('lightbox-caption');
const lightboxIndex = document.getElementById('lightbox-index');
const lightboxClose = document.getElementById('lightbox-close');
const lightboxPrev = document.getElementById('lightbox-prev');
const lightboxNext = document.getElementById('lightbox-next');

let photos = [];
let activeIndex = -1;
let lastTrigger = null;
let closeTimer = null;
let touchStart = null;
let objectUrls = [];

function stripExtension(fileName) {
  const dot = fileName.lastIndexOf('.');
  return dot > 0 ? fileName.slice(0, dot) : fileName;
}

function safeDecode(segment) {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function formatCount(n) {
  return n === 1 ? '1 photo' : `${n} photos`;
}

function formatIndex(index, total) {
  const pad = total >= 10 ? 2 : 1;
  const cur = String(index + 1).padStart(pad, '0');
  const max = String(total).padStart(pad, '0');
  return `${cur} / ${max}`;
}

async function scanDirectoryListing(dirUrl, photosRootPrefix, seenFiles, seenDirs, depth = 0) {
  if (depth > MAX_SCAN_DEPTH || seenDirs.has(dirUrl)) return [];
  seenDirs.add(dirUrl);

  let res;
  try {
    res = await fetch(dirUrl, { cache: 'no-cache' });
  } catch {
    return null;
  }
  if (!res.ok) return null;

  const contentType = res.headers.get('content-type') || '';
  if (!contentType.includes('text/html') && !contentType.includes('application/xhtml')) {
    return null;
  }

  const html = await res.text();
  const baseUrl = res.url || dirUrl;
  const doc = new DOMParser().parseFromString(html, 'text/html');
  if (doc.getElementById('gallery')) return null;
  const links = Array.from(doc.querySelectorAll('a[href]'));

  const results = [];
  const subdirs = [];

  for (const link of links) {
    const rawHref = link.getAttribute('href') || '';
    if (!rawHref || rawHref.startsWith('#') || rawHref.startsWith('?')) continue;

    let resolved;
    try {
      resolved = new URL(rawHref, baseUrl);
    } catch {
      continue;
    }

    if (resolved.origin !== window.location.origin) continue;
    if (!resolved.pathname.startsWith(photosRootPrefix)) continue;

    const relFromPhotos = resolved.pathname.slice(photosRootPrefix.length);
    if (!relFromPhotos || relFromPhotos === '/') continue;

    const segments = relFromPhotos.split('/').filter(Boolean);
    if (segments.some((s) => safeDecode(s).startsWith('.'))) continue;

    if (resolved.pathname.endsWith('/')) {
      subdirs.push(resolved.href);
      continue;
    }

    const fileName = safeDecode(segments[segments.length - 1] || '');
    if (!IMAGE_EXT_RE.test(fileName)) continue;
    if (seenFiles.has(resolved.href)) continue;

    seenFiles.add(resolved.href);
    results.push({
      sortKey: safeDecode(relFromPhotos),
      name: stripExtension(fileName),
      src: resolved.href,
    });
  }

  for (const subdir of subdirs) {
    const nested = await scanDirectoryListing(
      subdir,
      photosRootPrefix,
      seenFiles,
      seenDirs,
      depth + 1,
    );
    if (Array.isArray(nested)) {
      results.push(...nested);
    }
  }

  return results;
}

function inferGitHubRepo() {
  const host = window.location.hostname;
  if (!host.endsWith('.github.io')) return null;

  const owner = host.slice(0, -'.github.io'.length);
  const pathParts = window.location.pathname.split('/').filter(Boolean);
  const repo = pathParts[0] || `${owner}.github.io`;
  if (!owner || !repo) return null;

  return { owner, repo };
}

async function scanGitHubDirectory(owner, repo, folderPath = 'photos', depth = 0) {
  if (depth > MAX_SCAN_DEPTH) return [];
  const apiUrl = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${folderPath
    .split('/')
    .map(encodeURIComponent)
    .join('/')}`;

  const res = await fetch(apiUrl, {
    headers: { Accept: 'application/vnd.github+json' },
  });
  if (!res.ok) return [];

  const entries = await res.json();
  if (!Array.isArray(entries)) return [];

  const items = [];
  for (const entry of entries) {
    if (!entry || typeof entry.name !== 'string' || entry.name.startsWith('.')) continue;

    if (entry.type === 'dir') {
      items.push(...(await scanGitHubDirectory(owner, repo, entry.path, depth + 1)));
    } else if (entry.type === 'file' && IMAGE_EXT_RE.test(entry.name)) {
      const rel = entry.path.replace(/^photos\//, '');
      const encodedRel = rel
        .split('/')
        .map((segment) => encodeURIComponent(segment))
        .join('/');
      items.push({
        sortKey: rel,
        name: stripExtension(entry.name),
        src: `./photos/${encodedRel}`,
      });
    }
  }

  return items;
}

async function loadFromPhotosFolder() {
  const photosRootUrl = new URL('./photos/', window.location.href);
  const seenFiles = new Set();
  const seenDirs = new Set();

  if (window.location.protocol !== 'file:') {
    const listed = await scanDirectoryListing(
      photosRootUrl.href,
      photosRootUrl.pathname,
      seenFiles,
      seenDirs,
    );
    if (Array.isArray(listed)) {
      return { status: listed.length ? 'ok' : 'empty', items: listed };
    }

    const gh = inferGitHubRepo();
    if (gh) {
      try {
        const ghItems = await scanGitHubDirectory(gh.owner, gh.repo);
        return { status: ghItems.length ? 'ok' : 'empty', items: ghItems };
      } catch {
        return { status: 'no-listing', items: [] };
      }
    }

    return { status: 'no-listing', items: [] };
  }

  return { status: 'file-protocol', items: [] };
}

function revokeObjectUrls() {
  for (const url of objectUrls) {
    URL.revokeObjectURL(url);
  }
  objectUrls = [];
}

function renderGallery(items, emptyMode = 'empty') {
  photos = [...items].sort((a, b) =>
    a.sortKey.localeCompare(b.sortKey, undefined, { numeric: true, sensitivity: 'base' }),
  );
  countEl.textContent = formatCount(photos.length);
  galleryEl.replaceChildren();

  if (photos.length === 0) {
    galleryEl.hidden = true;
    emptyEl.hidden = false;
    pickFolderBtn.hidden = true;

    if (emptyMode === 'file-protocol') {
      emptyMessageEl.innerHTML =
        'open via a local server (<code>python3 -m http.server</code>) or select your <code>photos/</code> folder';
      pickFolderBtn.hidden = false;
    } else if (emptyMode === 'no-listing') {
      emptyMessageEl.innerHTML =
        'directory listing is off for <code>photos/</code> — run <code>python3 -m http.server</code> or select the folder';
      pickFolderBtn.hidden = false;
    } else {
      emptyMessageEl.innerHTML = 'drop photos into <code>photos/</code>';
    }
    return;
  }

  galleryEl.hidden = false;
  emptyEl.hidden = true;

  const fragment = document.createDocumentFragment();

  photos.forEach((photo, index) => {
    const item = document.createElement('div');
    item.className = 'gallery__item';
    item.setAttribute('role', 'listitem');

    const trigger = document.createElement('button');
    trigger.type = 'button';
    trigger.className = 'polaroid-trigger';
    trigger.dataset.index = String(index);
    trigger.setAttribute('aria-label', `open ${photo.name}`);

    const figure = document.createElement('figure');
    figure.className = 'polaroid';

    const media = document.createElement('div');
    media.className = 'polaroid__media';

    const img = document.createElement('img');
    img.className = 'polaroid__img';
    img.loading = 'lazy';
    img.decoding = 'async';
    img.alt = photo.name;

    const reveal = () => {
      media.classList.add('is-loaded');
      img.classList.add('is-loaded');
    };
    img.addEventListener('load', reveal, { once: true });
    img.addEventListener('error', reveal, { once: true });
    img.src = photo.src;
    if (img.complete && img.naturalWidth > 0) {
      reveal();
    }

    media.appendChild(img);

    const chin = document.createElement('figcaption');
    chin.className = 'polaroid__chin';
    chin.textContent = photo.name;

    figure.append(media, chin);
    trigger.appendChild(figure);
    item.appendChild(trigger);
    fragment.appendChild(item);
  });

  galleryEl.appendChild(fragment);
}

function preloadPhoto(index) {
  if (photos.length <= 1) return;
  const wrapped = (index + photos.length) % photos.length;
  const preloader = new Image();
  preloader.src = photos[wrapped].src;
}

function showLightboxPhoto(index) {
  if (!photos.length) return;
  activeIndex = (index + photos.length) % photos.length;
  const photo = photos[activeIndex];

  lightboxIndex.textContent = formatIndex(activeIndex, photos.length);
  const single = photos.length <= 1;
  lightboxPrev.hidden = single;
  lightboxNext.hidden = single;

  lightboxImg.classList.remove('is-loaded');
  lightboxImg.alt = photo.name;
  lightboxImg.src = photo.src;
  lightboxCaption.textContent = photo.name;

  if (lightboxImg.complete && lightboxImg.naturalWidth > 0) {
    lightboxImg.classList.add('is-loaded');
  }

  preloadPhoto(activeIndex + 1);
  if (photos.length > 2) {
    preloadPhoto(activeIndex - 1);
  }
}

function openLightbox(index, triggerEl) {
  if (!photos.length) return;
  if (closeTimer) {
    clearTimeout(closeTimer);
    closeTimer = null;
  }

  lastTrigger = triggerEl || document.activeElement;
  showLightboxPhoto(index);

  lightboxEl.hidden = false;
  document.body.style.overflow = 'hidden';

  requestAnimationFrame(() => {
    lightboxEl.classList.add('is-open');
    lightboxClose.focus({ preventScroll: true });
  });
}

function closeLightbox() {
  if (lightboxEl.hidden) return;
  lightboxEl.classList.remove('is-open');
  document.body.style.overflow = '';
  activeIndex = -1;

  const finish = () => {
    if (closeTimer) {
      clearTimeout(closeTimer);
      closeTimer = null;
    }
    if (!lightboxEl.classList.contains('is-open')) {
      lightboxEl.hidden = true;
      if (lastTrigger && typeof lastTrigger.focus === 'function') {
        lastTrigger.focus({ preventScroll: true });
      }
      lastTrigger = null;
    }
  };

  lightboxEl.addEventListener('transitionend', finish, { once: true });
  closeTimer = setTimeout(finish, 200);
}

lightboxImg.addEventListener('load', () => {
  lightboxImg.classList.add('is-loaded');
});

lightboxImg.addEventListener('error', () => {
  lightboxImg.classList.add('is-loaded');
});

galleryEl.addEventListener('click', (event) => {
  const trigger = event.target.closest('.polaroid-trigger');
  if (!trigger) return;
  const index = Number.parseInt(trigger.dataset.index || '0', 10);
  openLightbox(index, trigger);
});

lightboxClose.addEventListener('click', closeLightbox);
lightboxPrev.addEventListener('click', () => showLightboxPhoto(activeIndex - 1));
lightboxNext.addEventListener('click', () => showLightboxPhoto(activeIndex + 1));

lightboxEl.addEventListener('click', (event) => {
  if (!event.target.closest('.polaroid--lightbox, button')) {
    closeLightbox();
  }
});

document.addEventListener('keydown', (event) => {
  if (lightboxEl.hidden) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    closeLightbox();
  } else if (event.key === 'ArrowRight') {
    event.preventDefault();
    showLightboxPhoto(activeIndex + 1);
  } else if (event.key === 'ArrowLeft') {
    event.preventDefault();
    showLightboxPhoto(activeIndex - 1);
  }
});

lightboxEl.addEventListener(
  'touchstart',
  (event) => {
    if (event.touches.length !== 1) {
      touchStart = null;
      return;
    }
    const touch = event.touches[0];
    touchStart = { x: touch.clientX, y: touch.clientY };
  },
  { passive: true },
);

lightboxEl.addEventListener(
  'touchend',
  (event) => {
    if (!touchStart || event.changedTouches.length !== 1) return;
    const touch = event.changedTouches[0];
    const dx = touch.clientX - touchStart.x;
    const dy = touch.clientY - touchStart.y;
    touchStart = null;

    if (Math.abs(dx) > 42 && Math.abs(dx) > Math.abs(dy) * 1.25) {
      if (dx < 0) {
        showLightboxPhoto(activeIndex + 1);
      } else {
        showLightboxPhoto(activeIndex - 1);
      }
    }
  },
  { passive: true },
);

pickFolderBtn.addEventListener('click', () => {
  pickFolderInput.click();
});

pickFolderInput.addEventListener('change', () => {
  const files = Array.from(pickFolderInput.files || []);
  if (!files.length) return;

  revokeObjectUrls();
  const items = [];

  for (const file of files) {
    if (file.name.startsWith('.') || !IMAGE_EXT_RE.test(file.name)) continue;
    const relPath = file.webkitRelativePath || file.name;
    const parts = relPath.split('/').filter(Boolean);
    if (parts.some((p) => p.startsWith('.'))) continue;

    const url = URL.createObjectURL(file);
    objectUrls.push(url);
    items.push({
      sortKey: relPath,
      name: stripExtension(file.name),
      src: url,
    });
  }

  renderGallery(items, 'empty');
});

window.addEventListener('pagehide', revokeObjectUrls);

async function init() {
  const result = await loadFromPhotosFolder();
  renderGallery(result.items, result.status);
}

init();
