const articleEl = document.getElementById('article');
const pdfNoteEl = document.getElementById('pdfNote');
const libraryEl = document.getElementById('library');
const libraryQueryEl = document.getElementById('libraryQuery');
const findByNameEl = document.getElementById('findByName');
const findByIdEl = document.getElementById('findById');
const libraryMessageEl = document.getElementById('libraryMessage');
const folderEl = document.getElementById('folder');
const pdfLayoutEl = document.getElementById('pdfLayout');
const uploadEl = document.getElementById('upload');
const savePagePdfEl = document.getElementById('savePagePdf');
const saveLinkEl = document.getElementById('saveLink');
const statusEl = document.getElementById('status');
const rootFolder = '/';
const librariesById = new Map();
let tabId;
let page;
let article;
let currentJob;
let librariesReady = false;
let foldersReady = false;
let submitting = false;
let findingLibrary = false;
let folderRequest = 0;

function status(message, kind = '') {
  statusEl.textContent = message;
  statusEl.className = kind;
}

function updateControls() {
  const locked = submitting || currentJob?.state === 'running';
  const canSave = !locked && foldersReady && !!folderEl.value;
  libraryEl.disabled = locked || !librariesReady;
  libraryQueryEl.disabled = locked || !page || findingLibrary;
  findByNameEl.disabled = libraryQueryEl.disabled || !libraryQueryEl.value?.trim();
  findByIdEl.disabled = findByNameEl.disabled;
  folderEl.disabled = locked || !foldersReady;
  pdfLayoutEl.disabled = locked || !page;
  uploadEl.hidden = !article;
  uploadEl.disabled = !canSave || !article;
  savePagePdfEl.textContent = pdfLayoutEl.value === 'reader' ? '正文转 PDF' : '整页转 PDF';
  savePagePdfEl.disabled = !canSave || !page;
  saveLinkEl.disabled = !canSave || !page;
}

async function call(action, fields = {}) {
  const result = await chrome.runtime.sendMessage({ action, ...fields });
  if (!result?.ok) throw new Error(result?.error || '扩展后台没有响应，请重新打开扩展。');
  return result.data;
}

function addLibraryOptions(libraries) {
  const selected = libraryEl.value;
  for (const library of libraries) {
    const previous = librariesById.get(library.id);
    const access = previous?.access === 'confirmed' ? previous.access : library.access;
    librariesById.set(library.id, { ...previous, ...library, access });
  }
  const choices = [...librariesById.values()];
  const names = new Map();
  for (const { name } of choices) names.set(name, (names.get(name) || 0) + 1);
  libraryEl.replaceChildren(new Option('请选择知识库', ''));
  for (const { id, name, access, role } of choices) {
    const suffix = names.get(name) > 1 ? ` · ID ${id.slice(-8)}` : '';
    const indicator = access === 'verify' ? `（${role ? role + '，' : ''}待校验）` : '';
    libraryEl.add(new Option(name + suffix + indicator, id));
  }
  if (librariesById.has(selected)) libraryEl.value = selected;
  librariesReady = Boolean(choices.length);
}

async function findLibrary(byId) {
  const query = libraryQueryEl.value.trim();
  if (!query || libraryQueryEl.disabled) return;
  findingLibrary = true;
  updateControls();
  libraryMessageEl.textContent = '正在向 ima 查询…';
  try {
    const libraries = byId ? [await call('lookupLibrary', { id: query })] :
      await call('searchLibraries', { query });
    if (!libraries.length) throw new Error('ima 未找到该知识库，可试用 OpenAPI 知识库 ID。');
    addLibraryOptions(libraries);
    libraryMessageEl.textContent = `找到 ${libraries.length} 个知识库，可在目标列表中选择。`;
  } catch (error) {
    libraryMessageEl.textContent = error.message;
  } finally {
    findingLibrary = false;
    updateControls();
  }
}

function showJob(job) {
  const source = job?.kind === 'pdf' ? article : page;
  if (!source || job?.tabId !== tabId || job.title !== source.title) return;
  if (job.id === currentJob?.id && job.revision < currentJob.revision) return;
  currentJob = job;
  const kind = job.state === 'running' ? '' : job.state === 'success' ? 'success' : 'error';
  const showLocation = job.state !== 'success';
  status(showLocation ? `${job.destination} · ${job.message}` : job.message, kind);
  updateControls();
}

async function loadFolders(preferredFolder) {
  const requestId = ++folderRequest;
  const knowledgeBaseId = libraryEl.value;
  foldersReady = false;
  updateControls();
  folderEl.replaceChildren(new Option(knowledgeBaseId ? '正在加载文件夹…' : '请先选择知识库', ''));
  if (!knowledgeBaseId) return;
  try {
    const folders = await call('listFolders', { knowledgeBaseId });
    if (requestId !== folderRequest) return;
    folderEl.replaceChildren(new Option('请选择存放位置', ''), new Option('根目录', rootFolder));
    for (const folder of folders) folderEl.add(new Option(folder.path, folder.id));
    if (preferredFolder === '' || folders.some(folder => folder.id === preferredFolder)) {
      folderEl.value = preferredFolder || rootFolder;
    }
    foldersReady = true;
  } catch (error) {
    if (requestId !== folderRequest) return;
    folderEl.replaceChildren(new Option('请选择存放位置', ''), new Option('根目录', rootFolder));
    foldersReady = true;
    status(`无法列出子文件夹，可选择根目录。 ${error.message}`, 'error');
  }
  updateControls();
}

async function init() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const url = Ima.normalizeWebUrl(tab?.url);
    if (!tab?.id || !url) throw new Error('请先打开要保存的网页。');
    tabId = tab.id;
    page = { url, title: tab.title?.trim() || new URL(url).hostname };
    articleEl.textContent = page.title;
    updateControls();
  } catch (error) {
    articleEl.textContent = error.message;
    articleEl.classList.add('error');
    return;
  }
  if (Cnki.isCnkiArticleUrl(page.url)) {
    try {
      article = await call('inspectArticle', { tabId });
      articleEl.textContent = article.title;
    } catch (error) {
      pdfNoteEl.textContent = error.message;
      pdfNoteEl.hidden = false;
    }
  }
  try { showJob(await call('getUploadStatus', { tabId })); }
  catch (error) { status(error.message, 'error'); }
  try {
    const libraries = await call('listLibraries');
    addLibraryOptions(libraries);
    if (!librariesReady) libraryMessageEl.textContent = '列表没有可见的知识库，可按名称或 OpenAPI ID 查找。';
    const retry = currentJob && currentJob.state !== 'success' && libraries.some(library => library.id === currentJob.knowledgeBaseId);
    if (!libraryEl.value) {
      if (retry) libraryEl.value = currentJob.knowledgeBaseId;
      else if (librariesById.size === 1 && libraries.length === 1) libraryEl.value = libraries[0].id;
    }
    if (retry && currentJob.layout === 'reader') pdfLayoutEl.value = 'reader';
    if (!folderRequest) await loadFolders(retry ? currentJob.folderId : undefined);
    else updateControls();
  } catch (error) {
    if (!librariesReady) libraryEl.replaceChildren(new Option('知识库列表不可用', ''));
    status(error.message, 'error');
    updateControls();
  }
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'session') return;
  for (const change of Object.values(changes)) showJob(change.newValue);
});

async function savePage(kind) {
  const source = kind === 'pdf' ? article : page;
  const button = kind === 'pdf' ? uploadEl : kind === 'pagePdf' ? savePagePdfEl : saveLinkEl;
  if (!source || button.disabled) return;
  const destination = `${librariesById.get(libraryEl.value).name} / ${folderEl.selectedOptions[0].textContent}`;
  const layout = kind === 'pagePdf' ? pdfLayoutEl.value : undefined;
  submitting = true;
  updateControls();
  try {
    showJob(await call('startUpload', {
      tabId, pageUrl: source.url, title: source.title, destination, kind,
      knowledgeBaseId: libraryEl.value, folderId: folderEl.value === rootFolder ? '' : folderEl.value,
      ...(layout ? { layout } : {}),
    }));
  } catch (error) {
    status(error.message, 'error');
  } finally {
    submitting = false;
    updateControls();
  }
}

libraryEl.addEventListener('change', () => loadFolders());
libraryQueryEl.addEventListener('input', updateControls);
findByNameEl.addEventListener('click', () => findLibrary(false));
findByIdEl.addEventListener('click', () => findLibrary(true));
libraryQueryEl.addEventListener('keydown', event => {
  if (event.key === 'Enter') void findLibrary(false);
});
folderEl.addEventListener('change', updateControls);
uploadEl.addEventListener('click', () => savePage('pdf'));
pdfLayoutEl.addEventListener('change', updateControls);
savePagePdfEl.addEventListener('click', () => savePage('pagePdf'));
saveLinkEl.addEventListener('click', () => savePage('link'));
document.getElementById('settings').addEventListener('click', () => chrome.runtime.openOptionsPage());
init();
