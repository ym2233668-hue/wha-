create extension if not exists "pgcrypto";

create table if not exists settings (
  key text primary key,
  value text not null
);

create table if not exists teams (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  invite_code text unique not null,
  batch_total integer not null default 0,
  batch_used integer not null default 0,
  debt_amount numeric not null default 0,
  batch_status text not null default 'settled', -- active | pending_settlement | settled
  is_default boolean not null default false,
  created_at timestamptz not null default now()
);

create table if not exists users (
  id uuid primary key default gen_random_uuid(),
  username text unique not null,
  password_hash text not null,
  role text not null default 'member', -- admin | leader | member
  team_id uuid references teams(id) on delete set null,
  allocated_quota integer not null default 0,
  used_quota integer not null default 0,
  is_banned boolean not null default false,
  ban_reason text default '',
  last_ip text default '',
  created_at timestamptz not null default now()
);

create table if not exists banned_ips (
  ip text primary key,
  reason text default '',
  banned_at timestamptz not null default now()
);

create table if not exists banners (
  id uuid primary key default gen_random_uuid(),
  title text not null,
  subtitle text default '',
  image_url text not null,
  link_url text default '',
  is_active boolean not null default true,
  created_at timestamptz not null default now()
);

create table if not exists chat_messages (
  id uuid primary key default gen_random_uuid(),
  team_id uuid not null references teams(id) on delete cascade,
  channel text not null, -- admin_leader | team_internal
  sender_id uuid not null references users(id) on delete cascade,
  sender_name text not null,
  sender_role text not null,
  message text not null,
  created_at timestamptz not null default now()
);

create table if not exists campaigns (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references users(id) on delete cascade,
  team_id uuid not null references teams(id) on delete cascade,
  status text not null default 'running', -- running | stopped | finished
  total integer not null default 0,
  success integer not null default 0,
  failed integer not null default 0,
  message text default '',
  image_url text default '',
  logs text default '',
  created_at timestamptz not null default now()
);

insert into settings (key, value) values
  ('maintenance_mode', 'false'),
  ('maintenance_message', 'الموقع تحت الصيانة والتحديث حاليًا، نعود قريبًا.'),
  ('price_per_1000', '200'),
  ('default_invite_code', 'DEFAULT-TEAM')
on conflict (key) do nothing;

insert into teams (name, invite_code, batch_total, batch_used, debt_amount, batch_status, is_default)
values ('التيم العام (أفراد)', 'DEFAULT-TEAM', 100, 0, 0, 'active', true)
on conflict (invite_code) do nothing;

-- حساب الأدمن الافتراضي: admin / admin123 (غيّر الباسورد بعد أول دخول)
insert into users (username, password_hash, role, team_id, allocated_quota, used_quota)
select 'admin', encode(digest('admin123', 'sha256'), 'hex'), 'admin', t.id, 999999, 0
from teams t where t.is_default = true
on conflict (username) do nothing;

insert into banners (title, subtitle, image_url, link_url, is_active)
select
  'إدارة حملات واتساب للفرق والليدرات بنظام الدفعات',
  'أرسل دفعاتك، وزّع على تيمك، وتابع المديونية والشات والبنرات من مكان واحد',
  'https://images.unsplash.com/photo-1611746872915-64382b5c76da?auto=format&fit=crop&w=1200&q=80',
  '#auth-box',
  true
where not exists (select 1 from banners);
