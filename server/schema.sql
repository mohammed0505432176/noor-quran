-- Noor (نور الحياة) backend schema on Neon. Idempotent: safe to run again.
create table if not exists noor_users (
  uid text primary key,                       -- 'u_' + random (guest) or 'g_' + Google subject
  kind text not null check (kind in ('guest','google')),
  email text,
  name text,
  created_at timestamptz not null default now(),
  seen_at timestamptz not null default now()
);
create table if not exists noor_progress (
  uid text primary key references noor_users(uid) on delete cascade,
  data jsonb not null,
  updated_at timestamptz not null default now()
);
create table if not exists noor_usage (
  uid text not null, day date not null default current_date, action text not null, n integer not null default 0,
  primary key (uid, day, action)
);
create table if not exists noor_families (
  id uuid primary key default gen_random_uuid(),
  code text not null unique check (code ~ '^[A-Z2-9]{6}$'),
  name text not null check (char_length(name) between 1 and 40),
  owner text not null,
  created_at timestamptz not null default now()
);
create table if not exists noor_members (
  uid text primary key,
  family_id uuid not null references noor_families(id) on delete cascade,
  name text not null check (char_length(name) between 1 and 24),
  stats jsonb not null default '{}'::jsonb,
  joined_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists noor_members_family_idx on noor_members(family_id);

-- ---------- grounding corpus (read-only reference data, loaded by scripts/load-corpus.ts) ----------
create table if not exists noor_surahs (s smallint primary key, name text not null, plain_name text not null, ayahs smallint not null, kind text not null);
create table if not exists noor_quran (
  s smallint not null, a smallint not null, uthmani text not null, clean text not null, tafsir text not null,
  plain text not null, sa text not null, st text not null,
  v tsvector generated always as (setweight(to_tsvector('simple', sa), 'A') || setweight(to_tsvector('simple', st), 'C')) stored,
  primary key (s, a));
create index if not exists noor_quran_v on noor_quran using gin (v);
create table if not exists noor_hadith (
  id serial primary key, book text not null, num text not null, ref text not null, text text not null, grade text not null, grader text not null,
  plain text not null, sf text not null,
  v tsvector generated always as (to_tsvector('simple', sf)) stored,
  unique (book, ref));
create index if not exists noor_hadith_v on noor_hadith using gin (v);
