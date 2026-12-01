(function(){async function e(){let{loadPyodide:e}=await import(`https://cdn.jsdelivr.net/pyodide/v0.27.7/full/pyodide.mjs`),t=await e({indexURL:`https://cdn.jsdelivr.net/pyodide/v0.27.7/full/`,stdout:()=>{},stderr:()=>{}});t.runPython(`"""Shared by Pyodide and offline CPython tests; test strings are never executed."""
import ast
import builtins
import __future__
import json
import reprlib


class Unsupported(ValueError):
    pass


# Do not expose whole module objects: e.g. collections.sys reaches sys.modules,
# including modules that the import allowlist intentionally excludes.
_MODULE_EXPORTS = {
    'math': ('acos acosh asin asinh atan atan2 atanh ceil comb copysign cos cosh '
             'degrees dist e erf erfc exp expm1 fabs factorial floor fmod frexp '
             'fsum gamma gcd hypot inf isclose isfinite isinf isnan isqrt lcm '
             'ldexp lgamma log log10 log1p log2 modf nan nextafter perm pi pow '
             'prod radians remainder sin sinh sqrt tan tanh tau trunc ulp').split(),
    'collections': 'Counter ChainMap defaultdict deque namedtuple OrderedDict UserDict UserList UserString'.split(),
    'heapq': 'heapify heappop heappush heappushpop heapreplace merge nlargest nsmallest'.split(),
    'itertools': ('accumulate chain combinations combinations_with_replacement compress count cycle '
                  'dropwhile filterfalse groupby islice permutations product repeat starmap takewhile tee zip_longest').split(),
    'functools': 'cache cached_property cmp_to_key lru_cache partial partialmethod reduce total_ordering update_wrapper wraps'.split(),
    'bisect': 'bisect bisect_left bisect_right insort insort_left insort_right'.split(),
}
_ALLOWED_MODULES = frozenset(_MODULE_EXPORTS)
_ALLOWED_BUILTINS = (
    'abs all any bin bool chr dict divmod enumerate filter float frozenset hex int '
    'isinstance issubclass iter len list map max min next oct ord pow print range '
    'repr reversed round set slice sorted str sum tuple zip Exception ValueError '
    'TypeError IndexError KeyError RuntimeError NotImplementedError ZeroDivisionError'
).split()


class _ModuleView:
    __slots__ = ('_values',)

    def __init__(self, module, names):
        object.__setattr__(self, '_values', {name: getattr(module, name) for name in names})

    def __getattr__(self, name):
        if name not in self._values:
            raise AttributeError('지원하지 않는 모듈 API: ' + name)
        return self._values[name]

    def __setattr__(self, name, value):
        raise AttributeError('모듈 API는 변경할 수 없습니다.')


def _safe_import(name, globals=None, locals=None, fromlist=(), level=0):
    # IMPORT_NAME supplies None for \`import math\`, a tuple for \`from math ...\`.
    fromlist = fromlist or ()
    if level or name not in _ALLOWED_MODULES or any(n not in _MODULE_EXPORTS[name] for n in fromlist):
        raise Unsupported('지원하지 않는 import: ' + name)
    module = builtins.__import__(name, globals, locals, fromlist, level)
    return _ModuleView(module, _MODULE_EXPORTS[name])


def _literal(node):
    # ast.literal_eval also accepts set(); we deliberately require literal nodes.
    permitted = (ast.Constant, ast.List, ast.Tuple, ast.Dict, ast.Set, ast.UnaryOp,
                 ast.USub, ast.UAdd, ast.Load)
    if any(not isinstance(n, permitted) for n in ast.walk(node)):
        raise Unsupported('입력/예상 출력은 Python 리터럴만 지원합니다.')
    try:
        return ast.literal_eval(node)
    except (ValueError, TypeError, SyntaxError) as error:
        raise Unsupported('유효하지 않은 Python 리터럴입니다.') from error


def _parse_test(test, parameters):
    try:
        # Parses assignment-shaped keyword arguments, including nested commas
        # and quoted '=' characters. This AST is never compiled or executed.
        call = ast.parse('__inputs__(' + test['input'] + ')', mode='eval').body
        if not isinstance(call, ast.Call) or not isinstance(call.func, ast.Name) or call.func.id != '__inputs__' or call.args:
            raise Unsupported('name = literal 형태의 입력만 지원합니다.')
        names = [kw.arg for kw in call.keywords]
        if len(names) != len(set(names)) or set(names) != set(parameters):
            raise Unsupported('입력 이름이 명시된 함수 시그니처와 일치하지 않습니다.')
        values = {kw.arg: _literal(kw.value) for kw in call.keywords}
        expected = _literal(ast.parse(test['expectedOutput'], mode='eval').body)
        return values, expected
    except (SyntaxError, ValueError, TypeError) as error:
        raise Unsupported('지원하지 않는 테스트: ' + str(error)) from error


def _validate_source(source, signature, allow_empty_starter=False):
    try:
        tree = ast.parse(source, filename='<solution>')
    except IndentationError:
        # Starter templates deliberately leave the function body empty for the
        # ghost answer. Supply a parser-only body; never repair submitted code.
        significant = [line for line in source.splitlines() if line.strip() and not line.lstrip().startswith('#')]
        if not allow_empty_starter or not significant or not (
            significant[-1].startswith('def ') and significant[-1].rstrip().endswith(':')
        ):
            raise
        tree = ast.parse(source + '\\n    pass\\n', filename='<starter>')
    definitions = [n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name == signature['entrypoint']]
    if len(definitions) != 1:
        raise Unsupported('명시된 최상위 함수를 정확히 하나 정의하세요: ' + signature['entrypoint'])
    entry = definitions[0]
    args = entry.args
    if (args.posonlyargs or args.kwonlyargs or args.vararg or args.kwarg or args.defaults or
            [a.arg for a in args.args] != signature['parameters']):
        raise Unsupported('함수 시그니처가 문제의 명시된 시그니처와 다릅니다.')
    for node in tree.body:
        if not isinstance(node, (ast.FunctionDef, ast.Import, ast.ImportFrom)) and not (
            isinstance(node, ast.Expr) and isinstance(node.value, ast.Constant) and isinstance(node.value.value, str)
        ):
            raise Unsupported('최상위 함수 정의, 허용된 import, 문서 문자열만 지원합니다.')
    for node in ast.walk(tree):
        if isinstance(node, (ast.ClassDef, ast.AsyncFunctionDef, ast.Await, ast.Global, ast.Nonlocal)):
            raise Unsupported('클래스, async, global/nonlocal은 지원하지 않습니다.')
        if isinstance(node, ast.FunctionDef) and (node.decorator_list or node.args.defaults or any(node.args.kw_defaults) or getattr(node, 'type_params', [])):
            raise Unsupported('데코레이터, 기본 인수, 타입 매개변수는 지원하지 않습니다.')
        if isinstance(node, ast.Attribute) and node.attr.startswith('_'):
            raise Unsupported('비공개/특수 속성 접근은 지원하지 않습니다.')
        if isinstance(node, ast.Name) and node.id.startswith('__'):
            raise Unsupported('특수 이름 접근은 지원하지 않습니다.')
        if isinstance(node, ast.Import):
            if any(a.name not in _ALLOWED_MODULES for a in node.names):
                raise Unsupported('지원하지 않는 import입니다.')
        if isinstance(node, ast.ImportFrom):
            if node.level or node.module not in _ALLOWED_MODULES or any(a.name not in _MODULE_EXPORTS[node.module] for a in node.names):
                raise Unsupported('지원하지 않는 import입니다.')
    return tree


def _plain_value(value, depth=0):
    if depth > 50:
        raise ValueError('반환 값 중첩 제한 초과')
    if type(value) in (type(None), bool, int, float, str, bytes):
        return
    if type(value) in (list, tuple, set, frozenset, dict):
        for item in value:
            _plain_value(item, depth + 1)
            if type(value) is dict:
                _plain_value(value[item], depth + 1)
        return
    raise ValueError('반환 값은 기본 Python 값/컬렉션이어야 합니다.')


def _display(value):
    # Avoid constructing unbounded output strings in the UI/message channel.
    return reprlib.repr(value)[:2000]


class _PrintOutput:
    """Bound retained output independently for each test case."""
    limit = 10000

    def __init__(self):
        self.text = ''
        self.truncated = False

    def write(self, text):
        remaining = self.limit - len(self.text)
        self.text += text[:remaining]
        if len(text) > remaining:
            self.truncated = True
        return len(text)

    def flush(self):
        pass

    def print(self, *args, sep=' ', end='\\n', file=None, flush=False):
        if file is not None:
            raise ValueError('print의 file 지정은 지원하지 않습니다.')
        builtins.print(*args, sep=sep, end=end, file=self, flush=flush)


def execute_request(request):
    try:
        tests = request['tests']
        if not tests:
            raise Unsupported('테스트가 없으므로 통과로 처리하지 않습니다.')
        signature = request['signature']
        try:
            _validate_source(request['starterCode'], signature, allow_empty_starter=True)
        except SyntaxError as error:
            raise Unsupported('시작 코드의 함수 메타데이터가 유효하지 않습니다.') from error
        # Validate every test BEFORE executing any submitted code.
        for test in tests:
            _parse_test(test, signature['parameters'])
        tree = _validate_source(request['code'], signature)
        program = compile(tree, '<solution>', 'exec', flags=__future__.annotations.compiler_flag, dont_inherit=True)
    except Unsupported as error:
        return {'status': 'unavailable', 'message': str(error)}
    except BaseException as error:
        return {'status': 'error', 'message': type(error).__name__ + ': ' + str(error)[:2000]}

    results = []
    for test in tests:
        values, expected = _parse_test(test, signature['parameters'])
        result = {'id': test['id'], 'expected': _display(expected)}
        output = _PrintOutput()
        try:
            safe_builtins = {name: getattr(builtins, name) for name in _ALLOWED_BUILTINS}
            safe_builtins['__import__'] = _safe_import
            # Output is separate from the return value used for grading.
            safe_builtins['print'] = output.print
            namespace = {'__builtins__': safe_builtins, '__name__': '__solution__'}
            exec(program, namespace)
            actual = namespace[signature['entrypoint']](**values)
            _plain_value(actual)
            result.update(status='passed' if actual == expected else 'failed', actual=_display(actual))
        except BaseException as error:
            result.update(status='error', error=type(error).__name__ + ': ' + str(error)[:2000])
        result.update(stdout=output.text, stdoutTruncated=output.truncated)
        results.append(result)
    return {'status': 'completed', 'results': results}


def execute_json(payload):
    return json.dumps(execute_request(json.loads(payload)), ensure_ascii=False)
`);let n=t.globals.get(`execute_json`);for(let e of[`fetch`,`XMLHttpRequest`,`WebSocket`,`EventSource`,`WebTransport`,`Worker`,`importScripts`])Object.defineProperty(globalThis,e,{value:void 0,writable:!1,configurable:!1});self.onmessage=e=>{self.onmessage=null;try{if(e.data?.type!==`run`)throw Error(`Invalid worker request`);let t=JSON.parse(n(JSON.stringify(e.data.request)));self.postMessage({type:`result`,outcome:t})}catch(e){self.postMessage({type:`result`,outcome:{status:`error`,message:String(e).slice(0,2e3)}})}finally{n.destroy()}},self.postMessage({type:`ready`})}e().catch(e=>self.postMessage({type:`result`,outcome:{status:`error`,message:`Python 런타임 로딩 실패: ${String(e).slice(0,2e3)}`}}))})();