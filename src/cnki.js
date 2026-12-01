function isCnkiHost(hostname) {
  return hostname === 'cnki.net' || hostname.endsWith('.cnki.net');
}

function isCnkiArticleUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && isCnkiHost(url.hostname) &&
      (/\/kcms2?\/article\//i.test(url.pathname) || /\/kcms\/detail\//i.test(url.pathname));
  } catch {
    return false;
  }
}

function checkDownloadVerification(url) {
  if (!/^\/(?:bar\/)?verify(?:\/|$)/i.test(url.pathname)) return;
  const error = new Error('知网要求安全验证。请在论文页点击「PDF 下载」，完成验证后再返回扩展上传。');
  error.code = 'CNKI_VERIFICATION_REQUIRED';
  throw error;
}

function findArticlePdf(pageUrl, links) {
  if (!isCnkiArticleUrl(pageUrl)) return null;
  for (const link of links) {
    const marker = `${link.id || ''} ${link.className || ''}`.toLowerCase();
    const label = (link.text || '').toLowerCase();
    if (!(/pdfdown|btn-dlpdf/.test(marker) || /pdf\s*下载|下载\s*pdf/.test(label))) continue;
    if (/caj/.test(label) && !/pdf/.test(label)) continue;
    if (!link.href || /^(?:#|javascript:)/i.test(link.href.trim())) continue;
    try {
      const url = new URL(link.href, pageUrl);
      if (url.protocol !== 'https:' || !isCnkiHost(url.hostname)) continue;
      if (url.href === pageUrl || /\/reader\/flowpdf/i.test(url.pathname)) continue;
      if (url.searchParams.get('scope')?.toLowerCase() === 'trial') continue;
      return url.href;
    } catch { /* Ignore script-only controls. */ }
  }
  return null;
}

function cleanCnkiText(value) {
  return (value || '').replace(/\s+/g, ' ').trim();
}

function pickArticleTitle(citationTitle, pageTitle, heading) {
  const title = cleanCnkiText(citationTitle) ||
    cleanCnkiText(pageTitle).replace(/\s*[-–—]\s*中国知网\s*$/, '') || cleanCnkiText(heading);
  return title || '知网论文';
}

function cnkiNodeText(node) {
  return cleanCnkiText(node?.innerText || node?.textContent);
}

function readArticleMetadata(doc) {
  const meta = new Map();
  for (const node of doc.querySelectorAll('head meta[name]')) {
    const key = node.name.toLowerCase();
    const value = cleanCnkiText(node.content);
    if (!value) continue;
    if (!meta.has(key)) meta.set(key, []);
    meta.get(key).push(value);
  }
  const first = (...keys) => keys.map(key => meta.get(key)?.[0]).find(Boolean);
  const title = pickArticleTitle(first('citation_title', 'dc.title') ||
    cnkiNodeText(doc.querySelector('.wx-tit h1, .wx-tit-scholar h1')), doc.title, cnkiNodeText(doc.querySelector('h1')));
  const authorPart = doc.querySelector('#authorpart');
  const authorLinks = Array.from(authorPart?.querySelectorAll('a') || [], link => {
    const name = link.cloneNode(true);
    name.querySelectorAll('sup').forEach(note => note.remove());
    return cnkiNodeText(name);
  }).filter(Boolean);
  const authorText = cnkiNodeText(authorPart);
  const authorNames = meta.get('citation_author') || meta.get('dc.creator') ||
    (authorLinks.length ? authorLinks : [authorText]);
  const names = authorNames.flatMap(name => name.split(/\p{Script=Han}/u.test(name) ? /[;；、，,]/ : /[;；]/));
  const authors = [...new Set(names.map(cleanCnkiText).filter(Boolean))];

  const publication = doc.querySelector('.top-tip-scholar') || doc.querySelector('.top-tip');
  const publicationText = cnkiNodeText(publication);
  const issue = publicationText.match(/^(.*?)(?:\s*[.。,:：，|]\s*|\s+)(?=(?:(?:18|19|20)\d{2}(?!\d)|Vol(?:ume)?\.?\s*\d))/i);
  const journal = first('citation_journal_title', 'prism.publicationname') ||
    cnkiNodeText(publication?.querySelector('a[href*="/journal/" i], a[href*="pcode=CJFD" i]')) || issue?.[1] || '';
  const publicationYear = value => value?.match(/\b(?:18|19|20)\d{2}(?!\d)/)?.[0];
  const metadataDates = ['citation_publication_date', 'citation_date', 'citation_year', 'prism.publicationdate',
    'dc.date.issued', 'dcterms.issued', 'dc.date'];
  const year = metadataDates.map(key => publicationYear(first(key))).find(Boolean) ||
    publicationYear(publicationText.slice(issue?.[0].length || 0)) ||
    publicationYear(cnkiNodeText(doc.querySelector('.head-time, #ndate'))) || '';
  return { title, authors, year, journal, language: first('citation_language', 'dc.language', 'dc.language.iso', 'dcterms.language') || '' };
}

function safePdfNamePart(value) {
  return cleanCnkiText((value || '').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_'));
}

function articlePdfFileName({ title, authors = [], year, journal, language = '' }) {
  const maxStemLength = 160;
  const safeTitle = safePdfNamePart(title) || '知网论文';
  if (!authors.length && !year && !journal) return `${Array.from(safeTitle).slice(0, maxStemLength).join('')}.pdf`;

  const lang = language.toLowerCase();
  const english = /^(?:en(?:[-_]|$)|eng$|english$|英语$|英文$)/.test(lang) ||
    (!/^(?:zh(?:[-_]|$)|chi$|zho$|chinese$|中文$|汉语$)/.test(lang) && !/\p{Script=Han}/u.test(safeTitle));
  const shorten = (value, limit) => {
    const characters = Array.from(value);
    return characters.length <= limit ? value : `${characters.slice(0, limit - 1).join('').trimEnd()}…`;
  };
  const author = shorten(safePdfNamePart(authors.join(english ? ', ' : '、')) || '未知作者', 48);
  const source = shorten(safePdfNamePart(journal) || '未知期刊', 56);
  const date = year || '未知年份';
  const metadata = [author, date, source];
  const titleLength = maxStemLength - Array.from(metadata.join('_')).length - 1;
  const trimmedTitle = shorten(safeTitle, titleLength);
  const fields = english ? [trimmedTitle, ...metadata] : [...metadata, trimmedTitle];
  return `${fields.join('_')}.pdf`;
}

var cnkiApi = { isCnkiHost, isCnkiArticleUrl, checkDownloadVerification, findArticlePdf, pickArticleTitle,
  readArticleMetadata, safePdfNamePart, articlePdfFileName };
if (typeof module !== 'undefined') module.exports = cnkiApi;
if (typeof self !== 'undefined') self.Cnki = cnkiApi;
