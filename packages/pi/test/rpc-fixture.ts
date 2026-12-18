import { createRequire } from 'node:module';
import { chmod, mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

/** A real stdio process inside a verifiable official-shaped npm package. */
export async function mockPiPackage(version = '1.10.0', reported = version) {
  const parent = resolve('.verification', 'pi-process-tests');
  await mkdir(parent, { recursive: true });
  const directory = await mkdtemp(join(parent, 'space path '));
  const packageDir = join(directory, 'node_modules', '@earendil-works', 'pi-coding-agent');
  const bundle = join(packageDir, 'dist', 'bundle');
  await mkdir(bundle, { recursive: true });
  await writeFile(
    join(packageDir, 'package.json'),
    JSON.stringify({
      name: '@earendil-works/pi-coding-agent',
      version,
      type: 'module',
      bin: { pi: 'dist/bundle/cli.js' },
    }),
  );
  const executable = join(bundle, 'cli.js');
  const script = `#!/usr/bin/env node
import split from ${JSON.stringify(createRequire(import.meta.url).resolve('split2'))};
if (process.argv.includes('--version')) { console.log(${JSON.stringify(reported)}); process.exit(0); }
const output = (value) => process.stdout.write(JSON.stringify(value) + '\\n');
const reply = (command, data = {}) => output({type:'response', id:command.id, command:command.type, success:true, data});
const parser = split(/\\n/, JSON.parse);
process.stdin.pipe(parser);
parser.on('data', command => {
  switch(command.type) {
    case 'echo': setTimeout(() => reply(command, {payload:command.payload, id:command.id}), command.delay ?? 0); break;
    case 'get_state': reply(command, {pid:process.pid,args:process.argv.slice(2)}); break;
    case 'get_available_models': reply(command, {models:[{provider:'demo',id:'text-model',name:'Text',input:['text']}]}); break;
    case 'emit': output({type:'message_update',text:'hello\u2028world\u2029!'}); reply(command); break;
    case 'dialog': output({type:'extension_ui_request',id:'dialog-1',method:'input',title:'Name?'}); reply(command); break;
    case 'extension_ui_response': output({type:'dialog_answer',id:command.id,value:command.value}); break;
    case 'fail': output({type:'response',id:command.id,command:command.type,success:false,error:'native provider refused'}); break;
    case 'exit': process.exit(7); break;
    case 'never': break;
    case 'malformed': process.stdout.write('{"type":}\\n'); break;
    case 'partial': process.stdout.write(JSON.stringify({type:'response',id:command.id,command:command.type,success:true})); setTimeout(() => process.exit(0),10); break;
    case 'mismatch': output({type:'response',id:command.id,command:'other',success:true}); break;
    case 'linger': setInterval(()=>{},1000); reply(command); break;
    default: reply(command); break;
  }
});
parser.on('error', error => { console.error(error); process.exit(9); });
`;
  await writeFile(executable, script);
  await chmod(executable, 0o755);
  return { directory, packageDir, executable };
}
