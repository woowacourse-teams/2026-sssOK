"""조사 에이전트(#932)의 읽기 전용 도구를 Claude Code에 MCP(stdio)로 내보내는 서버.

agent.py가 `claude -p`를 실행할 때 이 서버만 연결한다. Claude Code의 기본 도구(Bash·파일 읽기·쓰기 등)는
모두 끄므로 모델이 쓸 수 있는 것은 agent_tools.py의 조회 도구 3개뿐이다.

- 표준 라이브러리만 쓴다(중앙 서버 기본 Python 3.9에서 실행).
- 도구 호출 수 상한을 여기서 건다. 넘으면 조회 대신 마무리하라는 오류를 돌려준다.
- 호출 기록은 --calls 파일에 한 줄씩 남겨 agent.py가 이슈·실행 기록에 쓴다.
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path
import sys

from .agent_report import GITHUB_KEY, read_key
from .agent_tools import Tools, ToolError
from .prometheus import DEFAULT_URL, Prometheus, QueryError

SERVER = 'sssok'
PROTOCOL = '2025-06-18'
MAX_TOOL_CALLS = 20


class Server:
    def __init__(self, tools, calls_path: Path | None, max_calls: int = MAX_TOOL_CALLS):
        self.tools, self.calls_path, self.max_calls, self.calls = tools, calls_path, max_calls, 0

    def handle(self, message: dict) -> dict | None:
        method, ident = message.get('method'), message.get('id')
        if ident is None:
            return None  # 알림(notifications/initialized 등)에는 응답하지 않는다.
        if method == 'initialize':
            requested = (message.get('params') or {}).get('protocolVersion') or PROTOCOL
            result = {'protocolVersion': requested, 'capabilities': {'tools': {}},
                      'serverInfo': {'name': SERVER, 'version': '1'}}
        elif method == 'ping':
            result = {}
        elif method == 'tools/list':
            result = {'tools': [{'name': d['name'], 'description': d['description'], 'inputSchema': d['input_schema']}
                                for d in self.tools.definitions()]}
        elif method == 'tools/call':
            result = self.call(message.get('params') or {})
        else:
            return {'jsonrpc': '2.0', 'id': ident, 'error': {'code': -32601, 'message': f'없는 메서드: {method}'}}
        return {'jsonrpc': '2.0', 'id': ident, 'result': result}

    def call(self, params: dict) -> dict:
        name, arguments = params.get('name', ''), params.get('arguments') or {}
        self.calls += 1
        if self.calls > self.max_calls:
            text, error = (f'조사 예산(도구 호출 {self.max_calls}회)을 모두 썼다. 더 조회하지 말고 '
                           '지금까지의 근거로 결과를 작성하라.'), True
        else:
            try:
                text, error = self.tools.run(name, dict(arguments)), False
            except (ToolError, QueryError, TypeError) as failure:
                text, error = f'오류: {failure}', True
        self.record(name, arguments, error)
        return {'content': [{'type': 'text', 'text': text}], 'isError': error}

    def record(self, name: str, arguments: dict, error: bool) -> None:
        if self.calls_path is None:
            return
        with self.calls_path.open('a') as out:
            out.write(json.dumps({'name': name, 'input': arguments, 'error': error}, ensure_ascii=False) + '\n')


def serve(server: Server, stdin=sys.stdin, stdout=sys.stdout) -> None:
    for line in stdin:
        if not line.strip():
            continue
        try:
            message = json.loads(line)
        except ValueError:
            reply = {'jsonrpc': '2.0', 'id': None, 'error': {'code': -32700, 'message': 'JSON이 아님'}}
        else:
            reply = server.handle(message)
        if reply is not None:
            stdout.write(json.dumps(reply, ensure_ascii=False) + '\n')
            stdout.flush()


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(prog='python3 -m ops_report.agent_mcp')
    parser.add_argument('--prometheus', default=DEFAULT_URL)
    parser.add_argument('--prometheus-token-file', type=Path)
    parser.add_argument('--env-file', type=Path, required=True)
    parser.add_argument('--calls', type=Path)
    args = parser.parse_args(argv)
    token = args.prometheus_token_file.read_text().strip() if args.prometheus_token_file else None
    try:
        github = read_key(args.env_file, GITHUB_KEY, r'(github_pat_|ghp_)[A-Za-z0-9_]+')
    except (OSError, RuntimeError):
        github = None  # 배포 이력 도구만 오류를 돌려준다.
    serve(Server(Tools(Prometheus(args.prometheus, token=token), github_token=github), args.calls))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
