'use strict';

const { Client } = require('pg');

async function main() {
  const client = new Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  const result = await client.query('SELECT count(*)::int AS n FROM fleet_test');
  if (result.rows[0].n === 0) {
    await client.query("INSERT INTO fleet_test (note) VALUES ('seeded')");
    console.log('sample-node seeded');
  } else {
    console.log('sample-node already has data, seed skipped');
  }
  await client.end();
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
