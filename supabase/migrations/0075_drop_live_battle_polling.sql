-- Retire live battle polling.
--
-- Live tracking polled the official API every couple of minutes per
-- subscription, which was the most expensive background path and is not part
-- of the stored-history sync. The feature, its scheduler and its bot commands
-- are removed; drop the dedicated tables and the two claim RPCs that only the
-- poller used.
--
-- Order matters: delivery rows reference subscriptions, and the RPCs reference
-- both tables, so remove dependants first.

DROP FUNCTION IF EXISTS public.resolve_live_delivery_claim(text, uuid, uuid, text, text, text, text);
DROP FUNCTION IF EXISTS public.live_delivery_claims_page(text, interval, integer, text);

DROP TABLE IF EXISTS public.live_battle_deliveries;
DROP TABLE IF EXISTS public.live_battle_polls;
DROP TABLE IF EXISTS public.guild_live_subscriptions;
