export type SweBenchCategory = 'python-web' | 'python-core' | 'javascript' | 'typescript';

export type SweBenchDatasetName =
  | 'princeton-nlp/SWE-bench_Verified'
  | 'SWE-bench/SWE-bench_Multilingual';

export interface SweBenchPoolEntry {
  readonly instanceId: string;
  readonly dataset: SweBenchDatasetName;
  readonly repo: string;
  readonly category: SweBenchCategory;
  readonly language: 'python' | 'javascript' | 'typescript';
  readonly difficulty: string;
  readonly summary: string;
}

export interface SweBenchInstance extends SweBenchPoolEntry {
  readonly baseCommit: string;
  readonly problemStatement: string;
  readonly hintsText?: string;
  readonly goldPatch: string;
  readonly testPatch: string;
  readonly failToPass: readonly string[];
  readonly passToPass: readonly string[];
}

export interface SweBenchPrediction {
  readonly instance_id: string;
  readonly model_name_or_path: string;
  readonly model_patch: string;
}

/**
 * Curated 20-instance open-source SWE-bench pool (4 categories x 5 instances).
 * Every instance_id is a real entry from official HuggingFace SWE-bench_Verified
 * or SWE-bench_Multilingual, selected for clear problem statements and bounded scope.
 */
export const SWEBENCH_POOL: readonly SweBenchPoolEntry[] = [
  // --- Category 1: python-web (SWE-bench_Verified) ---
  {
    instanceId: 'pallets__flask-5014',
    dataset: 'princeton-nlp/SWE-bench_Verified',
    repo: 'pallets/flask',
    category: 'python-web',
    language: 'python',
    difficulty: '<15 min fix',
    summary: 'Blueprint empty name validation in Flask',
  },
  {
    instanceId: 'psf__requests-1142',
    dataset: 'princeton-nlp/SWE-bench_Verified',
    repo: 'psf/requests',
    category: 'python-web',
    language: 'python',
    difficulty: '<15 min fix',
    summary: 'PreparedRequest Content-Length handling on bodyless GET requests',
  },
  {
    instanceId: 'psf__requests-1921',
    dataset: 'princeton-nlp/SWE-bench_Verified',
    repo: 'psf/requests',
    category: 'python-web',
    language: 'python',
    difficulty: '<15 min fix',
    summary: 'Session default header removal when value is set to None',
  },
  {
    instanceId: 'psf__requests-2317',
    dataset: 'princeton-nlp/SWE-bench_Verified',
    repo: 'psf/requests',
    category: 'python-web',
    language: 'python',
    difficulty: '<15 min fix',
    summary: 'Binary HTTP method decoding in requests Session',
  },
  {
    instanceId: 'psf__requests-2931',
    dataset: 'princeton-nlp/SWE-bench_Verified',
    repo: 'psf/requests',
    category: 'python-web',
    language: 'python',
    difficulty: '15 min - 1 hour',
    summary: 'Binary payload encoding edge case in requests models',
  },

  // --- Category 2: python-core (SWE-bench_Verified, larger repos & multi-file) ---
  {
    instanceId: 'pytest-dev__pytest-10051',
    dataset: 'princeton-nlp/SWE-bench_Verified',
    repo: 'pytest-dev/pytest',
    category: 'python-core',
    language: 'python',
    difficulty: '15 min - 1 hour',
    summary: 'caplog.get_records vs caplog.clear consistency in pytest logging',
  },
  {
    instanceId: 'pytest-dev__pytest-10081',
    dataset: 'princeton-nlp/SWE-bench_Verified',
    repo: 'pytest-dev/pytest',
    category: 'python-core',
    language: 'python',
    difficulty: '<15 min fix',
    summary: 'unittest skipped class tearDown handling with --pdb',
  },
  {
    instanceId: 'django__django-10554',
    dataset: 'princeton-nlp/SWE-bench_Verified',
    repo: 'django/django',
    category: 'python-core',
    language: 'python',
    difficulty: '1-4 hours',
    summary: 'Multi-file union queryset ordering bug across SQL compiler & query',
  },
  {
    instanceId: 'django__django-10999',
    dataset: 'princeton-nlp/SWE-bench_Verified',
    repo: 'django/django',
    category: 'python-core',
    language: 'python',
    difficulty: '<15 min fix',
    summary: 'Negative duration regex parsing in django.utils.dateparse',
  },
  {
    instanceId: 'sympy__sympy-12481',
    dataset: 'princeton-nlp/SWE-bench_Verified',
    repo: 'sympy/sympy',
    category: 'python-core',
    language: 'python',
    difficulty: '<15 min fix',
    summary: 'Non-disjoint cycle handling in SymPy Permutation constructor',
  },

  // --- Category 3: javascript (SWE-bench_Multilingual) ---
  {
    instanceId: 'axios__axios-4731',
    dataset: 'SWE-bench/SWE-bench_Multilingual',
    repo: 'axios/axios',
    category: 'javascript',
    language: 'javascript',
    difficulty: 'multilingual',
    summary: 'HTTP adapter handling bug in axios',
  },
  {
    instanceId: 'axios__axios-5085',
    dataset: 'SWE-bench/SWE-bench_Multilingual',
    repo: 'axios/axios',
    category: 'javascript',
    language: 'javascript',
    difficulty: 'multilingual',
    summary: 'Multi-file AxiosHeaders JS + TypeScript declaration fix',
  },
  {
    instanceId: 'axios__axios-6539',
    dataset: 'SWE-bench/SWE-bench_Multilingual',
    repo: 'axios/axios',
    category: 'javascript',
    language: 'javascript',
    difficulty: 'multilingual',
    summary: 'isAbsoluteURL helper scheme validation edge case',
  },
  {
    instanceId: 'preactjs__preact-2927',
    dataset: 'SWE-bench/SWE-bench_Multilingual',
    repo: 'preactjs/preact',
    category: 'javascript',
    language: 'javascript',
    difficulty: 'multilingual',
    summary: 'DOM prop diffing bug in preact props handler',
  },
  {
    instanceId: 'preactjs__preact-3010',
    dataset: 'SWE-bench/SWE-bench_Multilingual',
    repo: 'preactjs/preact',
    category: 'javascript',
    language: 'javascript',
    difficulty: 'multilingual',
    summary: 'Multi-file children diff + d.ts fix in preact',
  },

  // --- Category 4: typescript (SWE-bench_Multilingual) ---
  {
    instanceId: 'vuejs__core-11589',
    dataset: 'SWE-bench/SWE-bench_Multilingual',
    repo: 'vuejs/core',
    category: 'typescript',
    language: 'typescript',
    difficulty: 'multilingual',
    summary: 'Multi-package reactivity effect & apiWatch fix in Vue 3',
  },
  {
    instanceId: 'vuejs__core-11870',
    dataset: 'SWE-bench/SWE-bench_Multilingual',
    repo: 'vuejs/core',
    category: 'typescript',
    language: 'typescript',
    difficulty: 'multilingual',
    summary: 'renderList helper edge case in Vue runtime-core',
  },
  {
    instanceId: 'vuejs__core-11915',
    dataset: 'SWE-bench/SWE-bench_Multilingual',
    repo: 'vuejs/core',
    category: 'typescript',
    language: 'typescript',
    difficulty: 'multilingual',
    summary: 'Template tokenizer fix in Vue compiler-core',
  },
  {
    instanceId: 'facebook__docusaurus-9897',
    dataset: 'SWE-bench/SWE-bench_Multilingual',
    repo: 'facebook/docusaurus',
    category: 'typescript',
    language: 'typescript',
    difficulty: 'multilingual',
    summary: 'Markdown utility parsing fix in Docusaurus',
  },
  {
    instanceId: 'facebook__docusaurus-10130',
    dataset: 'SWE-bench/SWE-bench_Multilingual',
    repo: 'facebook/docusaurus',
    category: 'typescript',
    language: 'typescript',
    difficulty: 'multilingual',
    summary: 'Broken links checker fix in Docusaurus server',
  },
];
