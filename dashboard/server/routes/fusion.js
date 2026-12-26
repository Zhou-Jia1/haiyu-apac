'use strict';

const { archive, isDay } = require('../../lib/fusion-archive');

function reject(res, status, code, message) {
  return res.status(status).json({ ok: false, error: { code, message } });
}

function read(res, lookup) {
  let data;
  try {
    data = lookup();
  } catch {
    return reject(res, 503, 'ARCHIVE_UNAVAILABLE', '历史快照不可用，请查阅原研究报告。');
  }
  if (!data) return reject(res, 404, 'NOT_FOUND', '找不到该研究窗口。');
  return res.json({ ok: true, data });
}

function registerFusionRoutes(app, { interactive }) {
  const root = '/api/fusion';
  app.use(root, interactive);
  const params = req => new URL(req.originalUrl, 'http://127.0.0.1').searchParams;
  app.get(root + '/summary', (req, res) => {
    if (params(req).size) return reject(res, 400, 'INVALID_ARGUMENT', '摘要不接受查询参数。');
    return read(res, () => archive.summary());
  });
  app.get(root + '/window', (req, res) => {
    const query = params(req);
    const period = query.get('period'), size = query.get('size'), start = query.get('start');
    // Exactly three entries and three required values exclude duplicate and unknown keys.
    if (query.size !== 3 || !period || !/^[a-z]+$/.test(period) ||
        !['12', '24'].includes(size) || !isDay(start)) {
      return reject(res, 400, 'INVALID_ARGUMENT', '请指定历史时期、股票池和窗口起始日。');
    }
    return read(res, () => archive.window(period, Number(size), start));
  });
}

module.exports = { registerFusionRoutes };
