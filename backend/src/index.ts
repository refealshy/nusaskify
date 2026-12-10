import { app } from './app.js';
import { config } from './config.js';

app.listen(config.port, (err) => {
  if (err) throw err;
  console.log(`API:      http://localhost:${config.port}/api`);
  console.log(`API docs: http://localhost:${config.port}/api-docs`);
});
