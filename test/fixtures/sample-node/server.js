'use strict';

const http = require('http');
const { Client } = require('pg');

const port = Number(process.env.PORT || 3000);
let client = null;
let dbReady = false;

async function connect() {
  client = new Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  await client.query(
    'CREATE TABLE IF NOT EXISTS fleet_test (id serial primary key, note text, created_at timestamptz default now())'
  );
  dbReady = true;
}

async function connectWithRetry() {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    try {
      await connect();
      return;
    } catch (err) {
      console.error(`database connection attempt ${attempt + 1} failed: ${err.message}`);
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
  }
  throw new Error('database did not become reachable');
}

const server = http.createServer(async (req, res) => {
  try {
    if (req.url === '/health') {
      await client.query('SELECT 1');
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('ok');
      return;
    }
    if (req.url === '/count') {
      const result = await client.query('SELECT count(*)::int AS n FROM fleet_test');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ count: result.rows[0].n, demo: process.env.DEMO_MODE || null }));
      return;
    }
    if (req.url === '/insert' && req.method === 'POST') {
      await client.query('INSERT INTO fleet_test (note) VALUES ($1)', [`request-${Date.now()}`]);
      const result = await client.query('SELECT count(*)::int AS n FROM fleet_test');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ count: result.rows[0].n }));
      return;
    }
    const result = await client.query('SELECT count(*)::int AS n FROM fleet_test');
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html><body><h1>sample-node</h1><p>rows=${result.rows[0].n}</p><p>demo=${process.env.DEMO_MODE || 'false'}</p></body></html>`);
  } catch (err) {
    res.writeHead(503, { 'Content-Type': 'text/plain' });
    res.end(`unavailable: ${err.message}`);
  }
});

connectWithRetry()
  .then(() => {
    server.listen(port, '0.0.0.0', () => console.log(`sample-node listening on ${port}`));
  })
  .catch((err) => {
    console.error(`database connection failed: ${err.message}`);
    process.exitCode = 1;
    server.listen(port, '0.0.0.0', () => console.log(`sample-node listening on ${port} (db unavailable)`));
  });

process.on('SIGTERM', () => {
  server.close(() => {
    if (!client) process.exit(0);
    client.end().finally(() => process.exit(0));
  });
});
