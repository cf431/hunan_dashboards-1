const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const CONFIG_PATH = path.join(ROOT, 'config.json');

function pick(value) {
  return value === undefined || value === null || value === '' ? null : value;
}

function loadDbConfig() {
  if (!fs.existsSync(CONFIG_PATH)) {
    throw new Error(`Database config not found: ${CONFIG_PATH}`);
  }

  const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  const data = raw && raw.database ? raw.database : {};
  const config = {
    host: pick(data.host),
    port: Number(pick(data.port) || 3306),
    user: pick(data.username) || pick(data.user),
    password: pick(data.password),
    database: pick(data.database),
  };

  const missing = Object.entries(config)
    .filter(([key, value]) => key !== 'port' && !value)
    .map(([key]) => key);

  if (missing.length) {
    throw new Error(
      `Database config missing fields: ${missing.join(', ')}. ` +
      `Please update ${CONFIG_PATH}.`
    );
  }

  return config;
}

module.exports = {
  loadDbConfig,
};
