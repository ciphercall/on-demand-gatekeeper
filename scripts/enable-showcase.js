'use strict';
const fs = require('fs');
const path = require('path');
const dir = path.resolve(__dirname, '..', 'config', 'projects');
let enabled = 0;
for (const name of fs.readdirSync(dir).filter((f) => f.endsWith('.json'))) {
  const file = path.join(dir, name);
  const project = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (project.tier === 'showcase' && project.enabled !== true) {
    project.enabled = true;
    fs.writeFileSync(file, `${JSON.stringify(project, null, 2)}\n`);
    enabled += 1;
  }
}
console.log(`enabled ${enabled} showcase projects`);
