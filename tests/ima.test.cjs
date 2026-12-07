const test = require('node:test');
const assert = require('node:assert/strict');
const { createImaClient, normalizeWebUrl } = require('../src/ima.js');

const credentials = { clientId: 'id', apiKey: 'key' };
const bytes = new TextEncoder().encode('%PDF-1.7\n%%EOF').buffer;

function fakeApi(responses, calls) {
  return async (url, init) => {
    const action = url.split('/').pop();
    calls.push({ action, body: JSON.parse(init.body), headers: init.headers });
    return { ok: true, json: async () => responses[action] };
  };
}

test('Ima imports links into the exact selected folder and uses the library ID for its root', async () => {
  const url = 'https://example.org/article?ref=guide#method';
  const calls = [];
  const client = createImaClient(credentials, fakeApi({
    import_urls: { code: 0, data: { results: { [url]: { url, ret_code: 0, media_id: 'page' } } } },
  }, calls));
  for (const folderId of ['nested-folder', '']) {
    assert.equal(await client.importWebLink({ url, knowledgeBaseId: 'library', folderId }), 'page');
  }
  assert.deepEqual(calls.map(call => call.action), ['import_urls', 'import_urls']);
  assert.deepEqual(calls.map(call => call.body), [
    { knowledge_base_id: 'library', folder_id: 'nested-folder', urls: [url] },
    { knowledge_base_id: 'library', folder_id: 'library', urls: [url] },
  ]);
});

test('per-link errors are reported even when the IMA request itself succeeded', async () => {
  const url = 'https://example.org/article';
  const calls = [];
  const client = createImaClient(credentials, fakeApi({
    import_urls: { code: 0, data: { results: { [url]: { url, ret_code: 42 } } } },
  }, calls));
  await assert.rejects(client.importWebLink({ url, knowledgeBaseId: 'library', folderId: 'folder' }), /未能导入网页链接.*42/);
  assert.equal(calls.length, 1);
});

test('browser pages, local files, credentials and incomplete responses do not count as saved links', async () => {
  for (const url of ['edge://settings/', 'file:///tmp/site.html', 'https://reader:password@example.org/']) {
    assert.equal(normalizeWebUrl(url), null);
  }
  const calls = [];
  const client = createImaClient(credentials, fakeApi({ import_urls: { code: 0, data: { results: {} } } }, calls));
  await assert.rejects(client.importWebLink({ url: 'file:///tmp/site.html', knowledgeBaseId: 'library', folderId: '' }), /有效/);
  assert.equal(calls.length, 0);
  await assert.rejects(client.importWebLink({ url: 'https://example.org/', knowledgeBaseId: 'library', folderId: '' }), /未返回这条链接的导入结果/);
});

test('explains rejected IMA credentials and keeps authenticated requests on the official endpoint', async () => {
  const client = createImaClient(credentials, async (url, init) => {
    assert.match(url, /^https:\/\/ima\.qq\.com\/openapi\/wiki\/v1\/(get_addable_knowledge_base_list|search_knowledge_base)$/);
    assert.equal(init.redirect, 'error');
    return { ok: false, status: 401 };
  });
  await assert.rejects(client.listLibraries(), /HTTP 401.*扩展设置.*重新测试连接/);
});

test('an ambiguous IMA save timeout tells the reader to verify the destination before retrying', async () => {
  const client = createImaClient(credentials, async (_url, init) => {
    assert.ok(init.signal instanceof AbortSignal);
    throw new DOMException('response timed out', 'TimeoutError');
  });
  await assert.rejects(client.request('add_knowledge', {}), /保存响应超时.*先核对知识库/);
});

test('lists writable libraries and uploads PDF before registering it', async () => {
  const calls = [];
  const responses = {
    get_addable_knowledge_base_list: { code: 0, data: { addable_knowledge_base_list: [{ id: 'kb1', name: '文献' }], is_end: true } },
    search_knowledge_base: { code: 0, data: { info_list: [], is_end: true } },
    check_repeated_names: { code: 0, data: { results: [{ name: '论文.pdf', is_repeated: false }] } },
    create_media: { code: 0, data: { media_id: 'media1', cos_credential: { cos_key: 'file', bucket_name: 'bucket', region: 'ap-test', secret_id: 'a', secret_key: 'b' } } },
    add_knowledge: { code: 0, data: { media_id: 'media1' } },
  };
  const client = createImaClient(credentials, fakeApi(responses, calls));
  assert.deepEqual(await client.listLibraries(), [{ id: 'kb1', name: '文献' }]);
  const uploads = [];
  const id = await client.uploadPdf({ buffer: bytes, fileName: '论文.pdf', knowledgeBaseId: 'kb1', cosUpload: async (...args) => { uploads.push(args); } });
  assert.equal(id, 'media1');
  assert.equal(uploads.length, 1);
  assert.deepEqual(calls.map(c => c.action), ['get_addable_knowledge_base_list', 'search_knowledge_base', 'check_repeated_names', 'create_media', 'add_knowledge']);
  assert.equal(calls[4].body.file_info.file_name, '论文.pdf');
  assert.equal(calls[4].body.media_type, 1);
  assert.equal(calls[0].headers['ima-openapi-apikey'], 'key');
});

test('only returns libraries accepted by read-only access checks, even for new or unknown roles', async () => {
  const calls = [];
  const client = createImaClient(credentials, async (url, init) => {
    const action = url.split('/').pop();
    const body = JSON.parse(init.body);
    calls.push({ action, body });
    if (action === 'check_repeated_names') {
      const responses = {
        subscribed: { code: 110030 },
        blocked: { code: 220030 },
        incomplete: { code: 0, data: { results: [] } },
      };
      const response = responses[body.knowledge_base_id] ?? {
        code: 0, data: { results: [{ name: body.params[0].name, is_repeated: true }] },
      };
      return { ok: true, json: async () => response };
    }
    const pages = body.cursor === '' ? {
      info_list: [
        { kb_id: 'own', kb_name: '同一自建库', role_type: '创建者' },
        { kb_id: 'shared=', kb_name: '合作文献', role_type: '协作者', base_type: '共享知识库' },
        { kb_id: 'subscribed', kb_name: '订阅文献', role_type: '普通成员', base_type: '我加入的订阅知识库' },
      ], is_end: false, next_cursor: 'more',
    } : {
      info_list: [
        { kb_id: 'admin', kb_name: '另一共享库', role_type: '管理员', base_type: '共享知识库' },
        { kb_id: 'new-role', kb_name: '新版协作库', role_type: '外部编辑', base_type: '项目知识库' },
        { kb_id: 'unknown', kb_name: '角色未知' },
        { kb_id: 'same-name', kb_name: '合作文献', role_type: '协作者', base_type: '共享知识库' },
        { kb_id: 'blocked', kb_name: '权限已撤销', role_type: '管理员' },
        { kb_id: 'incomplete', kb_name: '暂无法核对' },
      ], is_end: true, next_cursor: 'unused',
    };
    const data = action === 'get_addable_knowledge_base_list' ?
      { addable_knowledge_base_list: [{ id: 'own', name: '个人知识库' }, { kb_id: 'verified=', kb_name: '已授权团队库' }], is_end: true } : pages;
    return { ok: true, json: async () => ({ code: 0, data }) };
  });
  assert.deepEqual(await client.listLibraries(), [
    { id: 'own', name: '个人知识库' },
    { id: 'verified=', name: '已授权团队库' },
    { id: 'shared=', name: '合作文献' },
    { id: 'admin', name: '另一共享库' },
    { id: 'new-role', name: '新版协作库' },
    { id: 'unknown', name: '角色未知' },
    { id: 'same-name', name: '合作文献' },
  ]);
  assert.deepEqual(calls.filter(c => c.action === 'search_knowledge_base').map(c => c.body), [
    { query: '', cursor: '', limit: 20 }, { query: '', cursor: 'more', limit: 20 },
  ]);
  assert.deepEqual(new Set(calls.map(c => c.action)), new Set([
    'get_addable_knowledge_base_list', 'search_knowledge_base', 'check_repeated_names',
  ]));
  assert.ok(calls.filter(c => c.action === 'check_repeated_names').every(c => !c.body.folder_id));
});

test('can find a library omitted from both default lists by name or exact OpenAPI ID', async () => {
  const calls = [];
  const id = 'external-id=';
  const client = createImaClient(credentials, async (url, init) => {
    const body = JSON.parse(init.body);
    if (url.endsWith('check_repeated_names')) {
      return { ok: true, json: async () => body.knowledge_base_id === 'blocked=' ? { code: 220030 } : {
        code: 0, data: { results: [{ name: body.params[0].name, is_repeated: false }] },
      } };
    }
    return fakeApi({
      search_knowledge_base: { code: 0, data: { is_end: true, info_list: [
        { kb_id: id, kb_name: '额外项目库' }, { kb_id: 'blocked=', kb_name: '只读库' },
      ] } },
      get_knowledge_base: { code: 0, data: { infos: { [id]: { name: '额外项目库' }, 'blocked=': { name: '只读库' } } } },
    }, calls)(url, init);
  });
  assert.deepEqual(await client.searchLibraries(' 额外项目库 '), [{ id, name: '额外项目库' }]);
  assert.deepEqual(await client.lookupLibrary(id), { id, name: '额外项目库' });
  await assert.rejects(client.lookupLibrary('blocked='), /220030/);
  await assert.rejects(client.lookupLibrary('unavailable='), /ima 未返回该知识库/);
  assert.deepEqual(calls[0].body, { query: '额外项目库', cursor: '', limit: 20 });
  assert.deepEqual(calls[1].body, { ids: [id] });
});

test('uses the other discovery endpoint if one side is unavailable or returns an incomplete cursor', async () => {
  const calls = [];
  const responses = {
    get_addable_knowledge_base_list: { code: 0, data: { addable_knowledge_base_list: [], is_end: false } },
    search_knowledge_base: { code: 0, data: { is_end: true, info_list: [{ kb_id: 'visible', kb_name: '个人库' }] } },
    check_repeated_names: { code: 0, data: { results: [{ name: 'cnki-ima-permission-check.pdf', is_repeated: false }] } },
  };
  const client = createImaClient(credentials, fakeApi(responses, calls));
  assert.deepEqual(await client.listLibraries(), [{ id: 'visible', name: '个人库' }]);
  responses.get_addable_knowledge_base_list = { code: 0, data: {
    addable_knowledge_base_list: [{ id: 'w', name: '确认库' }], is_end: true,
  } };
  responses.search_knowledge_base = { code: 110030 };
  assert.deepEqual(await client.listLibraries(), [{ id: 'w', name: '确认库' }]);
});

test('server permission errors stop shared uploads and stay attached to the selected library', async () => {
  const url = 'https://example.org/permission';
  const calls = [];
  const client = createImaClient(credentials, fakeApi({
    check_repeated_names: { code: 0, data: { results: [{ name: '论文.pdf', is_repeated: false }] } },
    create_media: { code: 110030, msg: '无权限' },
    import_urls: { code: 0, data: { results: { [url]: { ret_code: 220030 } } } },
  }, calls));
  await assert.rejects(client.uploadPdf({ buffer: bytes, fileName: '论文.pdf', knowledgeBaseId: 'shared=', folderId: 'chosen-folder',
    cosUpload: async () => assert.fail('permission failure must stop the upload') }), /拒绝.*110030.*所选知识库/);
  await assert.rejects(client.importWebLink({ url, knowledgeBaseId: 'shared=', folderId: 'chosen-folder' }), /拒绝.*220030.*所选知识库/);
  assert.deepEqual(calls.map(call => [call.action, call.body.knowledge_base_id]), [
    ['check_repeated_names', 'shared='], ['create_media', 'shared='], ['import_urls', 'shared='],
  ]);
});

test('duplicate and failed COS upload never register knowledge', async () => {
  const calls = [];
  const responses = {
    check_repeated_names: { code: 0, data: { results: [{ name: '论文.pdf', is_repeated: true }] } },
    create_media: { code: 0, data: { media_id: 'media1', cos_credential: { cos_key: 'file' } } },
  };
  const client = createImaClient(credentials, fakeApi(responses, calls));
  await assert.rejects(client.uploadPdf({ buffer: bytes, fileName: '论文.pdf', knowledgeBaseId: 'kb1', cosUpload: async () => {} }), /同名/);
  assert.deepEqual(calls.map(c => c.action), ['check_repeated_names']);
  responses.check_repeated_names.data.results[0].is_repeated = false;
  await assert.rejects(client.uploadPdf({ buffer: bytes, fileName: '论文.pdf', knowledgeBaseId: 'kb1', cosUpload: async () => { throw new Error('COS failed'); } }), /COS failed/);
  assert.equal(calls.some(c => c.action === 'add_knowledge'), false);
});

test('missing duplicate-check result cannot proceed to media creation', async () => {
  const calls = [];
  const client = createImaClient(credentials, fakeApi({ check_repeated_names: { code: 0, data: {} } }, calls));
  await assert.rejects(client.uploadPdf({ buffer: bytes, fileName: '论文.pdf', knowledgeBaseId: 'kb1', cosUpload: async () => {} }), /重名检查/);
  assert.deepEqual(calls.map(c => c.action), ['check_repeated_names']);
});

test('lists nested folders from ima knowledge entries', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ action: url.split('/').pop(), body });
    const root = !body.folder_id;
    return { ok: true, json: async () => ({ code: 0, data: {
      knowledge_list: root
        ? [{ media_id: 'f1', title: '参考文献', media_type: 99 }, { media_id: 'pdf1', title: '论文.pdf', media_type: 1 }]
        : body.folder_id === 'f1' ? [{ media_id: 'f2', title: '养老金', media_type: 99 }] : [],
      is_end: true,
    } }) };
  };
  const folders = await createImaClient(credentials, fetchImpl).listFolders('kb1');
  assert.deepEqual(folders, [
    { id: 'f1', name: '参考文献', path: '参考文献' },
    { id: 'f2', name: '养老金', path: '参考文献 / 养老金' },
  ]);
  assert.deepEqual(calls.map(c => c.body.folder_id), [undefined, 'f1', 'f2']);
});

test('checks duplicate and adds PDF within selected folder', async () => {
  const calls = [];
  const responses = {
    check_repeated_names: { code: 0, data: { results: [{ name: '论文.pdf', is_repeated: false }] } },
    create_media: { code: 0, data: { media_id: 'm1', cos_credential: { cos_key: 'file' } } },
    add_knowledge: { code: 0, data: { media_id: 'm1' } },
  };
  await createImaClient(credentials, fakeApi(responses, calls)).uploadPdf({
    buffer: bytes, fileName: '论文.pdf', knowledgeBaseId: 'kb1', folderId: 'f1', cosUpload: async () => {},
  });
  assert.equal(calls[0].body.folder_id, 'f1');
  assert.equal(calls[2].body.folder_id, 'f1');
});
