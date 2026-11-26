import https from 'node:https';

function httpsGet(host, apiPath, accessCode, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const url = new URL(`https://${host}${apiPath}`);
    if (accessCode) url.searchParams.set('access_code', accessCode);
    const req = https.request(
      {
        host: url.hostname,
        port: 443,
        path: url.pathname + url.search,
        method: 'GET',
        servername: url.hostname,
        headers: { 'User-Agent': 'filamentkassen/1.0', Accept: 'application/json' },
      },
      res => {
        let data = '';
        res.on('data', d => (data += d));
        res.on('end', () => {
          try {
            resolve({ status: res.statusCode, body: JSON.parse(data) });
          } catch {
            resolve({ status: res.statusCode, body: { raw: data.slice(0, 500) } });
          }
        });
      },
    );
    req.on('error', reject);
    req.setTimeout(timeoutMs, () => req.destroy(new Error('timeout talking to ' + host)));
    req.end();
  });
}

export function bambuConfig() {
  return {
    host: process.env.BAMBU_HOST || '',
    access_code: process.env.BAMBU_ACCESS_CODE || '',
  };
}

export async function bambuDevice() {
  const cfg = bambuConfig();
  if (!cfg.host) throw new Error('BAMBU_HOST er ikke sat');
  const { status, body } = await httpsGet(cfg.host, '/api/v1/report/device', cfg.access_code);
  if (status !== 200) throw new Error(`printer svarede med status ${status}`);
  return body;
}

function parseEntry(e) {
  const d = e.data ?? e;
  const fil = d.profile?.filament ?? d.filament ?? null;
  return {
    id: d.id ?? d.task_id ?? null,
    name: d.name ?? '',
    start_time: d.start_time ?? null,
    end_time: d.end_time ?? null,
    result: d.result ?? null,
    material: fil?.material ?? fil?.type ?? '',
    color: fil?.color?.name ?? fil?.color_name ?? (typeof fil?.color === 'string' ? fil.color : ''),
  };
}

export async function bambuHistory(limit = 30) {
  const cfg = bambuConfig();
  if (!cfg.host) throw new Error('BAMBU_HOST er ikke sat');
  const { status, body } = await httpsGet(cfg.host, '/api/history/v2/history', cfg.access_code);
  if (status !== 200) throw new Error(`printer svarede med status ${status}`);
  const data = body.data ?? body.history ?? (Array.isArray(body) ? body : []);
  return data.slice(0, limit).map(parseEntry);
}
