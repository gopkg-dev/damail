CREATE TABLE identity_providers (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  slug text NOT NULL UNIQUE, name text NOT NULL, type text NOT NULL DEFAULT 'oidc' CHECK (type = 'oidc'),
  issuer text NOT NULL, client_id text NOT NULL, client_secret_enc text,
  scopes text NOT NULL DEFAULT 'openid profile email',
  claims jsonb NOT NULL DEFAULT '{"username":"preferred_username","email":"email","name":"name","groups":"groups"}',
  allowed_email_domains text[] NOT NULL DEFAULT '{}', jit_provisioning boolean NOT NULL DEFAULT false,
  default_role text NOT NULL DEFAULT 'member' CHECK (default_role IN ('admin', 'member')),
  admin_groups text[] NOT NULL DEFAULT '{}', require_email_verified boolean NOT NULL DEFAULT true,
  enabled boolean NOT NULL DEFAULT false, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE TABLE user_identities (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider_id integer NOT NULL REFERENCES identity_providers(id) ON DELETE CASCADE,
  subject text NOT NULL, email text, last_login_at timestamptz, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX user_identities_provider_subject ON user_identities(provider_id, subject);
--> statement-breakpoint
CREATE TABLE sso_challenges (digest text PRIMARY KEY, expires_at timestamptz NOT NULL);
CREATE TABLE sso_sessions (
  id text PRIMARY KEY, user_id integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider_id integer NOT NULL REFERENCES identity_providers(id) ON DELETE CASCADE,
  subject text NOT NULL, sid text, id_token_enc text NOT NULL, expires_at timestamptz NOT NULL
);
CREATE TABLE sso_logout_replays (
  provider_id integer NOT NULL REFERENCES identity_providers(id) ON DELETE CASCADE,
  jti_hash text NOT NULL, expires_at timestamptz NOT NULL, PRIMARY KEY(provider_id, jti_hash)
);
--> statement-breakpoint
CREATE TABLE scim_tokens (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY, name text NOT NULL,
  provider_id integer NOT NULL REFERENCES identity_providers(id) ON DELETE CASCADE,
  token_hash text NOT NULL UNIQUE, prefix text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz, revoked_at timestamptz
);
CREATE TABLE scim_users (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider_id integer NOT NULL REFERENCES identity_providers(id) ON DELETE CASCADE,
  external_id text, name jsonb NOT NULL DEFAULT '{}', emails jsonb NOT NULL DEFAULT '[]',
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX scim_users_provider_external ON scim_users(provider_id, external_id);
CREATE UNIQUE INDEX scim_users_provider_user ON scim_users(provider_id, user_id);
