-- =============================================================================
-- Admin allowlist (2026-12-04)
--
-- Why: until now "can log in" meant "is admin". /admin had a public sign-up tab
-- and Supabase accepted new sign-ups without e-mail confirmation, so anyone could
-- create an account and open the back office.
--
-- What this file does (additive only: no existing table, policy or grant changes):
--   1. public.admin_users  : the list of accounts that are admins.
--   2. public.is_admin()   : true when the signed-in account is on that list.
--   The /admin page and requireAdmin() in lib/supabaseServer.js call is_admin().
--
-- ORDER (important, or every admin is locked out of /admin):
--   1. Run STEP 0 below to see the accounts that exist.
--   2. Put the real admin e-mails in STEP 3, then run this whole file.
--   3. Only then merge + deploy the code that checks is_admin().
--   Run by hand in the Supabase SQL editor. Never `supabase db push`.
--
-- Also do in the dashboard (this file cannot):
--   Authentication → Sign In / Providers → turn OFF "Allow new users to sign up".
--   Authentication → Users → delete accounts you do not recognise.
--
-- STEP 0 (read-only): who has an account today?
--   SELECT email, created_at, last_sign_in_at FROM auth.users ORDER BY created_at;
--
-- LATER: add an admin (create the account first: Authentication → Users → Add user)
--   INSERT INTO public.admin_users (user_id, email, note)
--   SELECT id, lower(email), 'ผู้จัดการร้าน' FROM auth.users WHERE lower(email) = 'new@example.com';
-- LATER: remove an admin
--   DELETE FROM public.admin_users WHERE email = 'old@example.com';
--
-- ROLLBACK (deploy the previous code first, it does not call is_admin()):
--   DROP FUNCTION IF EXISTS public.is_admin();
--   DROP TABLE IF EXISTS public.admin_users;
-- =============================================================================

BEGIN;

-- 1. The list ----------------------------------------------------------------
-- Keyed by the account id, not the e-mail text: an account that later changes its
-- e-mail to match a listed address still is not an admin.
CREATE TABLE IF NOT EXISTS public.admin_users (
    user_id    uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
    email      text NOT NULL,           -- for humans reading the list
    note       text,
    created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.admin_users ENABLE ROW LEVEL SECURITY;

-- No policies on purpose: the browser never reads this table, it only asks is_admin().
REVOKE ALL ON public.admin_users FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.admin_users TO service_role;

-- 2. The check ---------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.is_admin()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
    SELECT EXISTS (
        SELECT 1 FROM public.admin_users a WHERE a.user_id = (SELECT auth.uid())
    );
$$;

REVOKE ALL ON FUNCTION public.is_admin() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_admin() TO authenticated, service_role;

-- 3. Who is an admin ---------------------------------------------------------
-- >>> EDIT THIS LIST before running. One e-mail per line, lower case, with commas.
INSERT INTO public.admin_users (user_id, email, note)
SELECT u.id, lower(u.email), 'first admins 2026-12-04'
FROM auth.users u
WHERE lower(u.email) IN (
    'REPLACE-ME@example.com'
)
ON CONFLICT (user_id) DO NOTHING;

-- Safety net: refuse to finish with an empty list (nothing above is kept).
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM public.admin_users) THEN
        RAISE EXCEPTION 'admin_users is empty: put real admin e-mails in STEP 3 (they must already have an account) and run again';
    END IF;
END $$;

COMMIT;

-- Result: these accounts are admins now.
SELECT email, note, created_at FROM public.admin_users ORDER BY created_at;
