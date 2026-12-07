const API_BASE = 'https://ima.qq.com/openapi/wiki/v1/';
const PERMISSION_DENIED = new Set([403, 110030, 220030]);
const PERMISSION_CHECK_FILE = 'cnki-ima-permission-check.pdf';

function normalizeLibrary(row, fallbackId) {
  const id = [row?.id, row?.kb_id, row?.knowledge_base_id, fallbackId]
    .find(value => typeof value === 'string' && value.trim());
  const name = [row?.name, row?.kb_name].find(value => typeof value === 'string' && value.trim());
  if (!id || !name) return null;
  return { id, name: name.trim() };
}

function libraryPermissionError(code, detail) {
  const reason = typeof detail === 'string' && detail.trim() ? ` ${detail.trim()}` : '';
  const error = new Error(`ima 拒绝此知识库操作（代码 ${code}）。请核对所选知识库及文件夹的权限。${reason}`);
  error.code = Number(code);
  return error;
}

function normalizeWebUrl(value) {
  try {
    const url = new URL(value);
    if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password) return null;
    return url.href;
  } catch { return null; }
}

function createImaClient(credentials, fetchImpl = fetch) {
  if (!credentials?.clientId || !credentials?.apiKey) throw new Error('请先配置 ima Client ID 和 API Key');

  async function request(action, body) {
    const signal = AbortSignal.timeout(25_000);
    const writesToLibrary = action === 'add_knowledge' || action === 'import_urls';
    const timeoutMessage = writesToLibrary ? 'ima 保存响应超时。请先核对知识库，再重试。' : 'ima 请求超时，请稍后重试。';
    let response;
    try {
      response = await fetchImpl(API_BASE + action, {
        method: 'POST',
        redirect: 'error',
        signal,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'ima-openapi-clientid': credentials.clientId,
          'ima-openapi-apikey': credentials.apiKey,
        },
        body: JSON.stringify(body),
      });
    } catch (error) {
      if (signal.aborted || error.name === 'TimeoutError') throw new Error(timeoutMessage);
      if (writesToLibrary) throw new Error('ima 保存响应中断。请先核对知识库，再重试。');
      throw new Error('无法连接腾讯 ima 接口，请检查网络后重试。');
    }
    if (response.status === 401) {
      throw new Error('ima 认证失败（HTTP 401）。请在扩展设置中核对 Client ID 和 API Key，并重新测试连接。');
    }
    if (response.status === 403) {
      throw libraryPermissionError(403);
    }
    if (writesToLibrary && (response.status === 408 || response.status >= 500)) {
      throw new Error(`ima 保存响应异常（HTTP ${response.status}）。请先核对知识库，再重试。`);
    }
    if (!response.ok) throw new Error(`ima ${action} 请求失败（HTTP ${response.status}）。`);
    const result = await response.json().catch(() => {
      if (signal.aborted) throw new Error(timeoutMessage);
      if (writesToLibrary) throw new Error('未能确认 ima 的保存结果。请先核对知识库，再重试。');
      throw new Error('ima 接口返回了无法识别的数据，请稍后重试。');
    });
    if (PERMISSION_DENIED.has(Number(result.code))) throw libraryPermissionError(result.code, result.msg);
    if (result.code !== 0) throw new Error(result.msg || `ima ${action} 错误：${result.code}`);
    return result.data || {};
  }

  async function listLibraryPages(action, field, limit, params = {}) {
    const rows = [];
    const seen = new Set(['']);
    let cursor = '';
    for (let page = 0; page < 100; page++) {
      const data = await request(action, { ...params, cursor, limit });
      if (!Array.isArray(data[field])) throw new Error('ima 返回的知识库列表格式异常。');
      rows.push(...data[field]);
      if (data.is_end === true || (data.is_end === undefined && !data.next_cursor)) return rows;
      if (typeof data.next_cursor !== 'string' || !data.next_cursor || seen.has(data.next_cursor)) {
        throw new Error('ima 知识库列表分页不完整，请重新打开扩展。');
      }
      cursor = data.next_cursor;
      seen.add(cursor);
    }
    throw new Error('ima 知识库列表过长，请按库名或 OpenAPI ID 查找。');
  }

  async function listLibraries() {
    const [addable, visible] = await Promise.allSettled([
      listLibraryPages('get_addable_knowledge_base_list', 'addable_knowledge_base_list', 50),
      listLibraryPages('search_knowledge_base', 'info_list', 20, { query: '' }),
    ]);
    const confirmed = (addable.value ?? []).map(row => normalizeLibrary(row)).filter(Boolean);
    const visibleRows = visible.value ?? [];
    if (!confirmed.length && !visibleRows.length) {
      if (addable.status === 'rejected') throw addable.reason;
      if (visible.status === 'rejected') throw visible.reason;
    }
    return writableLibraries(visibleRows.map(row => normalizeLibrary(row)).filter(Boolean), confirmed);
  }

  async function searchLibraries(query) {
    if (typeof query !== 'string' || !query.trim()) throw new Error('请输入知识库名称。');
    const rows = await listLibraryPages('search_knowledge_base', 'info_list', 20, { query: query.trim() });
    return writableLibraries(rows.map(row => normalizeLibrary(row)).filter(Boolean));
  }

  async function lookupLibrary(value) {
    const id = typeof value === 'string' ? value.trim() : '';
    if (!id || id.length > 512 || /\s/u.test(id)) throw new Error('请输入有效的 OpenAPI 知识库 ID。');
    const { infos } = await request('get_knowledge_base', { ids: [id] });
    const row = infos && Object.hasOwn(infos, id) ? infos[id] : null;
    const library = normalizeLibrary(row, id);
    if (!library || library.id !== id) throw new Error('ima 未返回该知识库，请核对 OpenAPI ID 和访问权限。');
    await hasRepeatedPdf(PERMISSION_CHECK_FILE, id);
    return library;
  }

  async function writableLibraries(candidates, confirmed = []) {
    const allowed = new Map(confirmed.map(library => [library.id, library]));
    const unique = new Map(candidates.map(library => [library.id, library]));
    const unchecked = [...unique.values()].filter(library => !allowed.has(library.id));
    let firstError;
    for (let offset = 0; offset < unchecked.length; offset += 5) {
      const batch = unchecked.slice(offset, offset + 5);
      const checks = await Promise.allSettled(batch.map(library => hasRepeatedPdf(PERMISSION_CHECK_FILE, library.id)));
      for (const [index, check] of checks.entries()) {
        const library = batch[index];
        if (check.status === 'fulfilled') allowed.set(library.id, library);
        else if (!PERMISSION_DENIED.has(check.reason?.code)) firstError ??= check.reason;
      }
    }
    if (!allowed.size && firstError) throw firstError;
    return [...allowed.values()];
  }

  async function hasRepeatedPdf(fileName, knowledgeBaseId, folderId) {
    const { results } = await request('check_repeated_names', {
      params: [{ name: fileName, media_type: 1 }], knowledge_base_id: knowledgeBaseId,
      ...(folderId ? { folder_id: folderId } : {}),
    });
    if (!Array.isArray(results) || results.length !== 1 || results[0]?.name !== fileName ||
        typeof results[0].is_repeated !== 'boolean') {
      throw new Error('ima 未返回可靠的重名检查结果。');
    }
    return results[0].is_repeated;
  }

  async function listFolders(knowledgeBaseId) {
    if (!knowledgeBaseId) throw new Error('没有选择目标知识库');
    const folders = [];
    const queue = [{ id: '', path: '' }];
    let requests = 0;
    for (let index = 0; index < queue.length; index++) {
      const parent = queue[index];
      let cursor = '';
      do {
        if (++requests > 1000) throw new Error('知识库文件夹数量过多，无法完整列出');
        const body = { knowledge_base_id: knowledgeBaseId, cursor, limit: 50 };
        if (parent.id) body.folder_id = parent.id;
        const data = await request('get_knowledge_list', body);
        for (const item of data.knowledge_list || []) {
          if (item.media_type !== 99 || !item.media_id || !item.title) continue;
          const path = parent.path ? `${parent.path} / ${item.title}` : item.title;
          folders.push({ id: item.media_id, name: item.title, path });
          queue.push({ id: item.media_id, path });
        }
        if (folders.length > 500) throw new Error('知识库文件夹数量过多，无法完整列出');
        if (data.is_end) break;
        if (!data.next_cursor || data.next_cursor === cursor) throw new Error('ima 文件夹分页数据不完整');
        cursor = data.next_cursor;
      } while (true);
    }
    return folders;
  }

  async function uploadPdf({ buffer, fileName, knowledgeBaseId, folderId, cosUpload, onStatus = () => {} }) {
    if (!(buffer instanceof ArrayBuffer) || !buffer.byteLength) throw new Error('PDF 内容为空');
    if (!fileName?.toLowerCase().endsWith('.pdf')) throw new Error('PDF 文件名无效');
    if (!knowledgeBaseId) throw new Error('没有选择目标知识库');
    onStatus('正在检查知识库中是否已有同名文件');
    if (await hasRepeatedPdf(fileName, knowledgeBaseId, folderId)) {
      throw new Error('目标知识库已有同名 PDF，未重复上传');
    }

    onStatus('正在创建 ima 文件');
    const created = await request('create_media', {
      file_name: fileName,
      file_size: buffer.byteLength,
      content_type: 'application/pdf',
      knowledge_base_id: knowledgeBaseId,
      file_ext: 'pdf',
    });
    if (!created.media_id || !created.cos_credential?.cos_key) throw new Error('ima 未返回媒体 ID 或 COS 凭证');

    onStatus('正在上传 PDF 到腾讯云');
    await cosUpload(buffer, created.cos_credential, 'application/pdf');
    onStatus('正在加入 ima 知识库');
    await request('add_knowledge', {
      media_type: 1,
      media_id: created.media_id,
      title: fileName,
      knowledge_base_id: knowledgeBaseId,
      ...(folderId ? { folder_id: folderId } : {}),
      file_info: {
        cos_key: created.cos_credential.cos_key,
        file_size: buffer.byteLength,
        file_name: fileName,
      },
    });
    return created.media_id;
  }

  async function importWebLink({ url, knowledgeBaseId, folderId }) {
    const link = normalizeWebUrl(url);
    if (!link) throw new Error('请选择有效的 HTTP 或 HTTPS 网页。');
    if (!knowledgeBaseId || typeof folderId !== 'string') throw new Error('请选择目标知识库及存放位置。');
    const { results } = await request('import_urls', {
      knowledge_base_id: knowledgeBaseId, folder_id: folderId || knowledgeBaseId, urls: [link],
    });
    const item = results?.[link];
    if (typeof item?.ret_code !== 'number') throw new Error('ima 未返回这条链接的导入结果。请先核对知识库，再重试。');
    if (PERMISSION_DENIED.has(item.ret_code)) throw libraryPermissionError(item.ret_code, item.err_msg || item.msg);
    if (item.ret_code !== 0) throw new Error(`ima 未能导入网页链接（代码 ${item.ret_code}）。`);
    if (!item.media_id) throw new Error('ima 未返回网页条目。请先核对知识库，再重试。');
    return item.media_id;
  }

  return { request, listLibraries, searchLibraries, lookupLibrary, listFolders, uploadPdf, importWebLink };
}
const imaApi = { createImaClient, normalizeWebUrl };
if (typeof module !== 'undefined') module.exports = imaApi;
if (typeof self !== 'undefined') self.Ima = imaApi;
