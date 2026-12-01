const test = require('node:test');
const assert = require('node:assert/strict');
const { isCnkiArticleUrl, findArticlePdf, pickArticleTitle, readArticleMetadata, articlePdfFileName } = require('../src/cnki.js');

test('accepts one CNKI article and rejects a results page', () => {
  assert.equal(isCnkiArticleUrl('https://kns.cnki.net/kcms2/article/abstract?v=abc'), true);
  assert.equal(isCnkiArticleUrl('https://kns.cnki.net/kns8s/defaultresult/index?kw=test'), false);
  assert.equal(isCnkiArticleUrl('https://evil.example/kcms2/article/abstract'), false);
});

test('uses the article page title instead of an unrelated login heading', () => {
  assert.equal(pickArticleTitle('', '养老金代际流动性：特征事实、传导机制与政策优化 - 中国知网', '自动登录'), '养老金代际流动性：特征事实、传导机制与政策优化');
});

test('selects the explicit PDF download control over other links', () => {
  const pageUrl = 'https://kns.cnki.net/kcms2/article/abstract?v=abc';
  const links = [
    { id: 'cajDown', className: '', text: 'CAJ下载', href: '/download?format=caj' },
    { id: 'pdfDown', className: '', text: 'PDF下载', href: '/download?format=pdf' },
  ];
  assert.equal(findArticlePdf(pageUrl, links), 'https://kns.cnki.net/download?format=pdf');
});

test('accepts thesis PDF link but rejects script and external URLs', () => {
  const pageUrl = 'https://kns.cnki.net/kcms2/article/abstract?v=abc';
  assert.equal(findArticlePdf(pageUrl, [{ id: '', className: 'btn-dlpdf', text: 'PDF下载', href: '/download?file=1' }]), 'https://kns.cnki.net/download?file=1');
  assert.equal(findArticlePdf(pageUrl, [{ id: 'pdfDown', className: '', text: 'PDF下载', href: 'javascript:download()' }]), null);
  assert.equal(findArticlePdf(pageUrl, [{ id: 'pdfDown', className: '', text: 'PDF下载', href: 'https://example.com/file.pdf' }]), null);
  assert.equal(findArticlePdf(pageUrl, [{ id: 'pdfDown', text: 'PDF下载', href: '#' }]), null);
  assert.equal(findArticlePdf(pageUrl, [{ id: 'pdfDown', text: 'PDF下载', href: '/reader/flowpdf?scope=trial' }]), null);
});

function articlePage(metadata = [], elements = {}, title = '论文标题 - 中国知网') {
  return {
    title,
    querySelectorAll: selector => selector === 'head meta[name]' ? metadata.map(([name, content]) => ({ name, content })) : [],
    querySelector: selector => elements[selector] || null,
  };
}

test('uses Chinese citation fields in author, year, journal, title order', () => {
  const article = readArticleMetadata(articlePage([
    ['citation_title', 'ESG 与企业创新'], ['citation_author', '王明'], ['citation_author', '李华'],
    ['citation_author', '王明'], ['citation_publication_date', '2025-06-01'], ['citation_journal_title', '经济研究'],
  ]));
  assert.equal(articlePdfFileName(article), '王明、李华_2025_经济研究_ESG 与企业创新.pdf');
});

test('reads English CNKI journal details and removes article author footnote marks', () => {
  const author = { cloneNode() {
    const copy = { textContent: 'Jane Smith1;', querySelectorAll: () => [{ remove() { copy.textContent = 'Jane Smith;'; } }] };
    return copy;
  } };
  const doc = articlePage([], {
    '.wx-tit h1, .wx-tit-scholar h1': { textContent: 'Innovation and Growth' },
    '#authorpart': { querySelectorAll: () => [author] },
    '.top-tip-scholar': {
      innerText: 'Journal of Finance | Volume 81, Issue 1. 2026. PP 10-23',
      querySelector: () => ({ textContent: 'Journal of Finance' }),
    },
  }, '创新与增长 - 中国知网');
  assert.equal(articlePdfFileName(readArticleMetadata(doc)), 'Innovation and Growth_Jane Smith_2026_Journal of Finance.pdf');
});

test('reads unlinked author and journal fields from a Chinese detail page', () => {
  const doc = articlePage([], {
    '#authorpart': { textContent: '王明, 李华', querySelectorAll: () => [] },
    '.top-tip': { innerText: '管理世界. 2025,41(08):35-48', querySelector: () => null },
  }, '地方治理与企业投资 - 中国知网');
  assert.equal(articlePdfFileName(readArticleMetadata(doc)), '王明、李华_2025_管理世界_地方治理与企业投资.pdf');
});

test('keeps missing fields in their positions and limits long names without dropping the journal', () => {
  assert.equal(articlePdfFileName({ title: '题目/副标题', authors: ['张三'] }), '张三_未知年份_未知期刊_题目_副标题.pdf');
  assert.equal(articlePdfFileName({ title: '题目' }), '题目.pdf');
  const name = articlePdfFileName({ title: 'Innovation '.repeat(40), authors: ['Smith, Jane'], year: '2025', journal: 'Journal of Finance' });
  assert.ok(Array.from(name).length <= 164);
  assert.match(name, /…_Smith, Jane_2025_Journal of Finance\.pdf$/);
});
