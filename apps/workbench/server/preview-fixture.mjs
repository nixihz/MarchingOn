const header = { id: '接口 ID', name: '接口名称', request_url: '请求地址' };

/**
 * 固定测试数据只用于真实前端构建预览，不转发请求或模拟生产鉴权。
 */
export function demoDemandFixture(url) {
  if (url.pathname === '/api/v1/auth/me') {
    return { status: 200, body: { data: {
      id: 1, account_name: '本地测试用户', company_name: '本地 fixture',
      status: 1, operator_role: 1,
    } } };
  }
  if (url.pathname === '/api/v1/menu/list') {
    return { status: 200, body: { data: { list: [
      { name: 'Interfaces', title: '接口列表', path: '/asset/interfaces', children: [] },
    ] } } };
  }
  if (url.pathname === '/api/v1/interfaces/list') {
    const name = url.searchParams.get('name') ?? '';
    const page = Math.max(1, Number(url.searchParams.get('page')) || 1);
    const pageSize = Math.min(100, Math.max(1, Number(url.searchParams.get('page_size')) || 10));
    if (name === '业务错误') {
      return { status: 200, body: { errors: { code: 'FIXTURE_BUSINESS_ERROR', details: '本地测试：列表业务查询失败。' } } };
    }
    if (name === '网络错误') {
      return { status: 503, body: { errors: { code: 'FIXTURE_UNAVAILABLE', details: '本地测试：服务暂不可用。' } } };
    }
    const count = name === '空结果' ? 0 : 18;
    const start = (page - 1) * pageSize;
    const list = Array.from({ length: Math.max(0, Math.min(pageSize, count - start)) }, (_, i) => ({
      id: start + i + 1,
      name: `${name || '默认条件'} · 测试接口 ${start + i + 1}`,
      request_url: `https://example.invalid/interfaces/${start + i + 1}`,
    }));
    return { status: 200, body: { data: { list, pagination: { page, page_size: pageSize, count }, header } } };
  }
  return null;
}
