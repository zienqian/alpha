import type {
  CodingContext,
  CommandInput,
  CommandInterceptor,
  FileAccess,
  FileWrite,
  HandsBackend,
  HandsCommandOptions,
  ListFilesInput,
  SearchFilesInput,
} from './contracts';
import { readFile, resolvePath, writeFile } from './files';
import { relativePath } from './internal';
import { runCommand } from './process/run-command';
import type { Shell } from './process/shell';
import { listFiles, searchFiles } from './search';

export function createLocalHandsBackend(
  cwd: string,
  shell: Shell | null,
  fileAccess: FileAccess,
  commandTimeoutMs: number | null,
  commandInterceptor?: CommandInterceptor,
): HandsBackend {
  return {
    shell,
    resolvePath: (path, missingLeaf = false, directory = false) =>
      resolvePath(cwd, path, missingLeaf, directory, fileAccess),
    readFile: (path, signal, maxBytes) =>
      readFile(cwd, path, signal, maxBytes, fileAccess),
    writeFile: (write: FileWrite, signal) =>
      writeFile(cwd, write, signal, undefined, fileAccess),
    listFiles: (input: ListFilesInput, signal) =>
      listFiles(cwd, input, signal, { fileAccess, commandTimeoutMs }),
    searchFiles: (input: SearchFilesInput, signal) =>
      searchFiles(cwd, input, signal, { fileAccess, commandTimeoutMs }),
    runCommand: async (input: CommandInput, options: HandsCommandOptions) => {
      if (commandInterceptor) {
        const intercepted = await commandInterceptor(input, options);
        if (intercepted) return intercepted;
      }
      return runCommand(cwd, shell, input, options, fileAccess);
    },
  };
}

export async function resolveCodingPath(
  context: CodingContext,
  path: string,
  missingLeaf = false,
  directory = false,
): Promise<string> {
  if (context.hands.resolvePath) {
    return context.hands.resolvePath(path, missingLeaf, directory);
  }
  return relativePath(path, directory);
}
