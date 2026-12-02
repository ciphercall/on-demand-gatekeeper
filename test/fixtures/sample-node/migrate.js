'use strict';

const { Client } = require('pg');

async function main() {
  const client = new Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  await client.query(
    'CREATE TABLE IF NOT EXISTS fleet_test (id serial primary key, note text, created_at timestamptz default now())'
  );
  await client.end();
  console.log('sample-node migration complete');
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
