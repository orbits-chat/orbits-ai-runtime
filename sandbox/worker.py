# SPDX-License-Identifier: Apache-2.0
import ast
import builtins
import csv
import datetime as dt
from decimal import Decimal
import errno
import io
import itertools
import json
import math
import operator
import resource
import seccomp
import statistics
import sys
from types import SimpleNamespace
from zoneinfo import ZoneInfo


def calculator(expression):
    ops = {ast.Add: operator.add, ast.Sub: operator.sub, ast.Mult: operator.mul,
           ast.Div: operator.truediv, ast.Mod: operator.mod, ast.Pow: operator.pow}

    def calculate(node):
        if isinstance(node, ast.Constant) and type(node.value) in (int, float):
            return Decimal(ast.get_source_segment(expression, node))
        if isinstance(node, ast.UnaryOp) and isinstance(node.op, (ast.UAdd, ast.USub)):
            value = calculate(node.operand)
            return -value if isinstance(node.op, ast.USub) else value
        if isinstance(node, ast.BinOp) and type(node.op) in ops:
            left, right = calculate(node.left), calculate(node.right)
            if isinstance(node.op, ast.Pow) and abs(right) > 10000:
                raise ValueError()
            return ops[type(node.op)](left, right)
        raise ValueError()

    if len(expression) > 512:
        raise ValueError()
    return str(calculate(ast.parse(expression, mode='eval').body))


def datetime(timezone='UTC', at=None, days=0):
    zone = ZoneInfo(timezone)
    value = dt.datetime.fromisoformat(at) if at else dt.datetime.now(dt.UTC)
    if not value.tzinfo or type(days) is not int:
        raise ValueError()
    local = value.astimezone(zone)
    if days:
        local = (local + dt.timedelta(days=days)).astimezone(dt.UTC).astimezone(zone)
    return {'iso': local.isoformat(timespec='seconds'), 'timezone': timezone, 'weekday': local.strftime('%A')}


def unit_convert(value, source, target):
    if type(value) not in (int, float) or not math.isfinite(value):
        raise ValueError()
    groups = [dict(mm=.001, cm=.01, m=1, km=1000, inch=.0254, ft=.3048, yd=.9144, mi=1609.344),
              dict(mg=.000001, g=.001, kg=1, t=1000, oz=.028349523125, lb=.45359237),
              dict(ml=.001, l=1, gal=3.785411784), dict(s=1, min=60, h=3600, day=86400)]
    if source in ('C', 'F', 'K'):
        c = {'C': value, 'F': (value-32)*5/9, 'K': value-273.15}[source]
        if c < -273.15:
            raise ValueError()
        return {'C': c, 'F': c*9/5+32, 'K': c+273.15}[target]
    group = next(g for g in groups if source in g and target in g)
    return value * group[source] / group[target]


def data_analysis(data, column=None):
    if data.lstrip().startswith('['):
        rows = json.loads(data, parse_float=Decimal)
    else:
        reader = csv.DictReader(io.StringIO(data), strict=True)
        if not reader.fieldnames or len(set(reader.fieldnames)) != len(reader.fieldnames):
            raise ValueError()
        rows = list(reader)
        if any(None in row or None in row.values() for row in rows):
            raise ValueError()
    if not rows or len(rows) > 2000:
        raise ValueError()
    if column is None and isinstance(rows[0], dict):
        return {'rows': len(rows), 'columns': list(rows[0])}
    values = [row[column] if column is not None else row for row in rows]
    numbers = [Decimal(str(v)) for v in values if v not in ('', None)]
    if not numbers or any(not x.is_finite() or abs(x.adjusted()) > 100 for x in numbers):
        raise ValueError()
    return {'count': len(numbers), 'missing': len(rows)-len(numbers), 'sum': str(sum(numbers)),
            'min': str(min(numbers)), 'max': str(max(numbers)), 'mean': str(statistics.mean(numbers)),
            'median': str(statistics.median(numbers)), 'population_stddev': str(statistics.pstdev(numbers))}


def bar_chart(values):
    peak = max(abs(v) for v in values.values()) or 1
    for label, value in values.items():
        print(label, '█' * round(abs(value) / peak * 24), value)


def python(code):
    # The syscall allowlist, not the language subset, enforces isolation. Never run if it fails to load.
    policy = seccomp.SyscallFilter(defaction=seccomp.ERRNO(errno.EPERM))
    for name in ('read', 'write', 'close', 'brk', 'mmap', 'munmap', 'mremap', 'madvise', 'futex',
                 'clock_gettime', 'rt_sigreturn', 'rt_sigprocmask', 'exit', 'exit_group'):
        policy.add_rule(seccomp.ALLOW, name)
    policy.load()
    modules = {'math': math, 'itertools': itertools, 'statistics': SimpleNamespace(**{
        name: getattr(statistics, name) for name in statistics.__all__}),
        'decimal': SimpleNamespace(Decimal=Decimal), 'json': SimpleNamespace(loads=json.loads, dumps=json.dumps)}

    def load(name, globals=None, locals=None, fromlist=(), level=0):
        if level or name not in modules or any(s.startswith('_') or s == '*' for s in fromlist or ()):
            raise ImportError()
        return modules[name]

    names = ('abs all any bool dict enumerate filter float int len list map max min pow print range '
             'reversed round set sorted str sum tuple zip').split()
    safe = {name: getattr(builtins, name) for name in names}
    safe['__import__'] = load
    tree = ast.parse(code)
    for node in ast.walk(tree):
        if ((isinstance(node, ast.Attribute) and node.attr.startswith('_')) or
                (isinstance(node, ast.Name) and node.id.startswith('__'))):
            raise ValueError()
    exec(compile(tree, '<calculation>', 'exec'), {'__builtins__': safe, 'bar_chart': bar_chart})


if __name__ == '__main__':
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    resource.setrlimit(resource.RLIMIT_CPU, (9, 10))
    resource.setrlimit(resource.RLIMIT_AS, (192 << 20, 192 << 20))
    resource.setrlimit(resource.RLIMIT_FSIZE, (16_384, 16_384))
    request = json.load(sys.stdin)
    tools = {f.__name__: f for f in (calculator, datetime, unit_convert, data_analysis, python)}
    result = tools[request['name']](**request['args'])
    if result is not None:
        print(json.dumps(result, ensure_ascii=False, allow_nan=False))
