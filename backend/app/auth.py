"""Account credentials, one-time challenges, and Redis sessions."""
import argparse
import hashlib
import hmac
import os
import secrets
import sqlite3
from contextlib import closing
from functools import lru_cache
from getpass import getpass
from pathlib import Path
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from fastapi.exceptions import RequestValidationError
from fastapi.routing import APIRoute
from pydantic import BaseModel, Field, TypeAdapter

from . import settings
from .gov_mysql import DBIntegrityError, is_gov_mysql_enabled, open_gov_mysql
from .captcha_image import GLYPHS, render_challenge


class AuthRoute(APIRoute):
    def get_route_handler(self):
        handle = super().get_route_handler()

        async def safe_handler(request):
            try:
                return await handle(request)
            except RequestValidationError:
                raise HTTPException(422, '请检查输入格式。') from None

        return safe_handler


router = APIRouter(prefix='/api/auth', route_class=AuthRoute)
COOKIE = 'finance_session'
SESSION_TTL = 8 * 3600
CHALLENGE_TTL = 180
CHALLENGE_CHARS = ''.join(GLYPHS)
USERNAME = Annotated[str, Field(pattern=r'^[a-zA-Z][a-zA-Z0-9_]{3,31}$')]
PASSWORD = Annotated[str, Field(min_length=6, max_length=128)]
ACCOUNT_TABLE = """CREATE TABLE IF NOT EXISTS accounts (
    id INTEGER PRIMARY KEY, phone TEXT UNIQUE,
    username TEXT UNIQUE COLLATE NOCASE, password_hash TEXT,
    status TEXT NOT NULL CHECK (status IN ('pending', 'active', 'disabled')),
    role TEXT NOT NULL CHECK (role IN ('viewer', 'analyst', 'admin')),
    branch TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    auth_version INTEGER NOT NULL DEFAULT 0
)"""
ALLOW_REQUEST = """
local count = redis.call('INCR', KEYS[1])
if count == 1 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end
return count <= tonumber(ARGV[2]) and 1 or 0
"""


class LoginRequest(BaseModel):
    username: USERNAME
    password: PASSWORD
    challenge_id: str = Field(pattern=r'^[A-Za-z0-9_-]{24}$')
    code: str = Field(pattern=r'^[A-Za-z0-9]{4}$')


class RegisterRequest(LoginRequest):
    confirm_password: PASSWORD


class AccountUpdate(BaseModel):
    status: Literal['active', 'disabled']
    role: Literal['viewer', 'analyst', 'admin']
    branch: str | None = Field(default=None, max_length=128)


@lru_cache
def redis_client():
    import redis

    return redis.Redis.from_url(
        os.getenv('REDIS_URL', 'redis://127.0.0.1:6379/0'),
        decode_responses=True,
        socket_connect_timeout=2,
        socket_timeout=2,
    )


def cache(operation, *args):
    try:
        from redis.exceptions import RedisError
    except ModuleNotFoundError as error:
        if error.name != 'redis':
            raise
        raise HTTPException(503, '登录服务缺少 Redis 客户端，请联系管理员。') from None

    try:
        return getattr(redis_client(), operation)(*args)
    except RedisError:
        raise HTTPException(503, '登录服务暂时不可用，请稍后重试。') from None


def accounts():
    if is_gov_mysql_enabled():
        return open_gov_mysql()
    path = Path(os.getenv('AUTH_DB_PATH', str(settings.ROOT / 'data' / 'accounts.sqlite3')))
    path.parent.mkdir(parents=True, exist_ok=True)
    db = sqlite3.connect(path, timeout=5)
    db.row_factory = sqlite3.Row
    try:
        if db.execute('PRAGMA user_version').fetchone()[0] < 2:
            with db:
                db.execute('BEGIN IMMEDIATE')
                if db.execute('PRAGMA user_version').fetchone()[0] == 0:
                    columns = {row['name'] for row in db.execute('PRAGMA table_info(accounts)')}
                    if columns and 'username' not in columns:
                        db.execute('ALTER TABLE accounts RENAME TO accounts_sms_legacy')
                        db.execute(ACCOUNT_TABLE)
                        db.execute("""INSERT INTO accounts (id, phone, status, role, branch, created_at)
                            SELECT id, phone, status, role, branch, created_at FROM accounts_sms_legacy""")
                        db.execute('DROP TABLE accounts_sms_legacy')
                    else:
                        db.execute(ACCOUNT_TABLE)
                    db.execute("""CREATE TABLE IF NOT EXISTS account_audit (
                        id INTEGER PRIMARY KEY, actor_id INTEGER NOT NULL, account_id INTEGER NOT NULL,
                        status TEXT NOT NULL, role TEXT NOT NULL, branch TEXT,
                        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
                    )""")
                    db.execute('PRAGMA user_version = 1')
                if db.execute('PRAGMA user_version').fetchone()[0] == 1:
                    db.execute("""UPDATE accounts SET status = 'active'
                                  WHERE status = 'pending' AND role = 'viewer'
                                  AND username IS NOT NULL AND password_hash IS NOT NULL""")
                    db.execute('PRAGMA user_version = 2')
    except Exception:
        db.close()
        raise
    return db


def namespaced(kind, value):
    return 'finance-qa:auth:' + kind + ':' + hashlib.sha256(value.encode()).hexdigest()


def code_digest(challenge_id, code):
    key = os.getenv('AUTH_OTP_SECRET', '')
    if len(key) < 32:
        raise HTTPException(503, '验证码服务尚未配置。')
    return hmac.new(key.encode(), (challenge_id + ':' + code).encode(), 'sha256').hexdigest()


def password_digest(password, salt):
    return hashlib.scrypt(password.encode(), salt=salt, n=2**15, r=8, p=3,
                          dklen=32, maxmem=64 * 1024**2)


def hash_password(password):
    salt = secrets.token_bytes(16)
    return 'scrypt$' + salt.hex() + '$' + password_digest(password, salt).hex()


def verify_password(password, stored):
    if stored is None:
        password_digest(password, bytes(16))
        return False
    _, salt, digest = stored.split('$')
    return hmac.compare_digest(password_digest(password, bytes.fromhex(salt)), bytes.fromhex(digest))


def rate_limit(key, period, limit):
    if not cache('eval', ALLOW_REQUEST, 1, key, period, limit):
        raise HTTPException(429, '操作太频繁，请稍后重试。')


def client_address(request):
    return request.client.host if request.client else 'unknown'


def validate_challenge(body, request):
    rate_limit(namespaced('attempt-ip', client_address(request)), 600, 30)
    expected = cache('getdel', namespaced('challenge', body.challenge_id))
    supplied = code_digest(body.challenge_id, body.code.upper())
    if not expected or not hmac.compare_digest(expected, supplied):
        raise HTTPException(400, '验证码错误或已失效，请重新输入。')


def current_account(request: Request):
    token = request.cookies.get(COOKIE)
    if not token or len(token) > 100:
        raise HTTPException(401, '请先登录。')
    session = cache('get', namespaced('session', token))
    if not session or ':' not in session:
        raise HTTPException(401, '登录已过期，请重新登录。')
    account_id, version = session.split(':', 1)
    with closing(accounts()) as db:
        account = db.execute('SELECT * FROM accounts WHERE id = ?', (account_id,)).fetchone()
    if account is None or account['status'] != 'active':
        raise HTTPException(403, '账号当前无法使用。')
    if str(account['auth_version']) != version:
        raise HTTPException(401, '账号权限已更新，请重新登录。')
    return dict(account)


def admin_account(account=Depends(current_account)):
    if account['role'] != 'admin':
        raise HTTPException(403, '需要管理员权限。')
    return account


@router.post('/challenge')
def challenge(request: Request, response: Response):
    rate_limit(namespaced('challenge-ip', client_address(request)), 60, 30)
    challenge_id = secrets.token_urlsafe(18)
    code = ''.join(secrets.choice(CHALLENGE_CHARS) for _ in range(4))
    cache('setex', namespaced('challenge', challenge_id), CHALLENGE_TTL, code_digest(challenge_id, code))
    response.headers['Cache-Control'] = 'no-store'
    return {'id': challenge_id, 'image': render_challenge(code), 'expires_in': CHALLENGE_TTL}


@router.post('/register', status_code=201)
def register(body: RegisterRequest, request: Request, response: Response):
    if body.password != body.confirm_password:
        raise HTTPException(400, '两次输入的密码不一致。')
    validate_challenge(body, request)
    rate_limit(namespaced('register-ip', client_address(request)), 3600, 6)
    password_hash = hash_password(body.password)
    try:
        with closing(accounts()) as db, db:
            cur = db.execute("""INSERT INTO accounts (username, password_hash, status, role)
                                VALUES (?, ?, 'active', 'viewer')""",
                             (body.username.lower(), password_hash))
            account = db.execute(
                'SELECT id, role, auth_version FROM accounts WHERE id = ?',
                (cur.lastrowid,),
            ).fetchone()
    except DBIntegrityError:
        raise HTTPException(409, '该账号已被使用。') from None
    return start_session(account, request, response)


@router.post('/login')
def login(body: LoginRequest, request: Request, response: Response):
    validate_challenge(body, request)
    username = body.username.lower()
    throttle = namespaced('login-account', username)
    rate_limit(throttle, 900, 10)
    with closing(accounts()) as db, db:
        account = db.execute('SELECT * FROM accounts WHERE username = ?', (username,)).fetchone()
    if not verify_password(body.password, account['password_hash'] if account else None):
        raise HTTPException(401, '账号或密码错误。')
    cache('delete', throttle)
    if account['status'] != 'active':
        raise HTTPException(403, '账号当前无法使用。')
    return start_session(account, request, response)


def start_session(account, request, response):
    old_token = request.cookies.get(COOKIE)
    token = secrets.token_urlsafe(32)
    cache('setex', namespaced('session', token), SESSION_TTL, f"{account['id']}:{account['auth_version']}")
    if old_token:
        cache('delete', namespaced('session', old_token))
    response.set_cookie(COOKIE, token, max_age=SESSION_TTL, httponly=True, samesite='strict',
                        secure=os.getenv('AUTH_COOKIE_SECURE', '1') != '0', path='/')
    return {'status': 'active', 'role': account['role']}


@router.post('/logout', status_code=204)
def logout(request: Request, response: Response):
    token = request.cookies.get(COOKIE)
    if token:
        cache('delete', namespaced('session', token))
    response.delete_cookie(COOKIE, path='/')


@router.get('/me')
def account_info(account=Depends(current_account)):
    return {k: account[k] for k in ('username', 'status', 'role', 'branch')}


@router.get('/accounts')
def list_accounts(_=Depends(admin_account)):
    with closing(accounts()) as db:
        return [dict(row) for row in db.execute(
            'SELECT id, username, phone, status, role, branch, created_at FROM accounts ORDER BY id DESC'
        )]


@router.patch('/accounts/{account_id}')
def update_account(account_id: int, body: AccountUpdate, admin=Depends(admin_account)):
    if account_id == admin['id']:
        raise HTTPException(400, '请由另一位管理员修改你的账号。')
    branch = body.branch.strip() if body.branch else None
    if body.status == 'active' and body.role != 'admin' and not branch:
        raise HTTPException(400, '请为用户指定可访问的支行。')
    with closing(accounts()) as db, db:
        changed = db.execute('UPDATE accounts SET status = ?, role = ?, branch = ?, auth_version = auth_version + 1 WHERE id = ?',
                             (body.status, body.role, branch, account_id))
        if changed.rowcount != 1:
            raise HTTPException(404, '账号不存在。')
        db.execute("""INSERT INTO account_audit (actor_id, account_id, status, role, branch)
                      VALUES (?, ?, ?, ?, ?)""",
                   (admin['id'], account_id, body.status, body.role, branch))
    return {'status': body.status, 'role': body.role, 'branch': branch}


@router.get('/audit')
def account_audit(_=Depends(admin_account)):
    with closing(accounts()) as db:
        return [dict(row) for row in db.execute('SELECT * FROM account_audit ORDER BY id DESC LIMIT 100')]


def create_admin(username, password):
    username = TypeAdapter(USERNAME).validate_python(username).lower()
    password = TypeAdapter(PASSWORD).validate_python(password)
    with closing(accounts()) as db, db:
        db.execute("""INSERT INTO accounts (username, password_hash, status, role)
                      VALUES (?, ?, 'active', 'admin')""", (username, hash_password(password)))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description='Create an administrator in the configured account database.')
    parser.add_argument('command', choices=['create-admin'])
    parser.add_argument('username')
    args = parser.parse_args()
    password = getpass('Password: ')
    if password != getpass('Repeat password: '):
        parser.error('Passwords do not match.')
    try:
        create_admin(args.username, password)
    except (ValueError, *DBIntegrityError):
        parser.error('Username unavailable or credentials do not meet format requirements.')
    print('Administrator created.')
