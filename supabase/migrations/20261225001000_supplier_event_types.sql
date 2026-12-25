-- The browser service sends three kinds of event to a supplier connection: the look at the page (price.monitor.result),
-- a change worth telling somebody about (price.monitor.changed) and a page that needs a person (price.monitor.intervention).
-- Until now only the first was understood, so the other two were answered 400 unknown_event_type and nothing kept them.
-- A change and an intervention are not prices: they are acknowledged as noted and kept in the supplier's event ledger, so
-- nothing is lost, and they never touch a feed, a listing, a product or a price. The signature, the rate limit, the event id
-- and the duplicate check are the same as for a price.

create or replace function public.supplier_event(p_supplier uuid, p_signature text, p_body text) returns jsonb language plpgsql security definer set search_path = '' as $$
declare v jsonb; eid text; why text := private.supplier_refusal(p_supplier, p_signature, p_body); res text; code text; pid text; l public.product_listings; src uuid; is_live boolean; price numeric; rrp numeric; seen timestamptz; old public.supplier_events; availability text; c int;
begin
  if why is not null then return private.answer(401, jsonb_build_object('error', why)); end if;
  begin perform private.hit_rate_limit('supplier:' || p_supplier, 300, interval '1 minute'); exception when raise_exception then return private.answer(429, '{"error": "rate_limited"}'); end;
  begin v := p_body::jsonb; exception when data_exception then return private.answer(400, '{"error": "not_json"}'); end;
  if jsonb_typeof(v) <> 'object' then return private.answer(400, '{"error": "not_json"}'); end if;
  select live into is_live from public.price_suppliers where id = p_supplier;
  if v ->> 'eventType' = 'connection.test' then return private.answer(200, jsonb_build_object('result', 'connected', 'mode', case when is_live then 'live' else 'test' end)); end if;
  eid := v ->> 'eventId'; pid := v ->> 'productId';
  if v ->> 'eventType' is distinct from 'price.monitor.result' and v ->> 'eventType' not in ('price.monitor.changed', 'price.monitor.intervention') then return private.answer(400, '{"error": "unknown_event_type"}'); end if;
  if eid is null or eid !~ '^[A-Za-z0-9_.:-]{1,128}$' then return private.answer(400, '{"error": "bad_event_id"}'); end if;

  -- A change or an intervention: kept as a note against the product it is about. No price, no feed, no listing update.
  if v ->> 'eventType' in ('price.monitor.changed', 'price.monitor.intervention') then
    code := case v ->> 'eventType' when 'price.monitor.changed' then 'change_noted' else 'intervention_noted' end;
    if pid is not null and pid is distinct from 'practice' then
      select (x.listing).id into l.id from private.supplier_pages(p_supplier) x where (x.listing).id::text = lower(pid);
    end if;
    perform pg_advisory_xact_lock(hashtext('supplier:' || p_supplier || eid));
    select * into old from public.supplier_events where supplier_id = p_supplier and event_id = eid;
    if old.result is not null then
      update public.supplier_events set times = times + 1 where supplier_id = p_supplier and event_id = eid;
      return private.answer(200, jsonb_strip_nulls(jsonb_build_object('result', old.result, 'reason', old.reason, 'duplicate', true)));
    end if;
    insert into public.supplier_events as e (supplier_id, event_id, listing_id, result, reason) values (p_supplier, eid, l.id, 'noted', code)
      on conflict (supplier_id, event_id) do update set received_at = now(), times = e.times + 1, listing_id = excluded.listing_id, result = excluded.result, reason = excluded.reason;
    return private.answer(200, jsonb_build_object('result', 'noted', 'reason', code));
  end if;

  if v ->> 'status' is null or v ->> 'status' not in ('success', 'failed', 'ambiguous') then return private.answer(400, '{"error": "bad_status"}'); end if;

  -- A message that was sent again is answered the same way and counted once.
  perform pg_advisory_xact_lock(hashtext('supplier:' || p_supplier || eid));
  select * into old from public.supplier_events where supplier_id = p_supplier and event_id = eid;
  if old.result = 'accepted' then
    update public.supplier_events set times = times + 1 where supplier_id = p_supplier and event_id = eid;
    return private.answer(200, jsonb_build_object('result', 'accepted', 'duplicate', true));
  end if;

  begin seen := (v ->> 'observedAt')::timestamptz; exception when data_exception then seen := null; end;
  if pid is distinct from 'practice' then
    select (x.listing).id, (x.listing).retailer_id, (x.listing).url, x.source_id into l.id, l.retailer_id, l.url, src from private.supplier_pages(p_supplier) x where (x.listing).id::text = lower(pid);
  end if;
  if l.id is null and pid is distinct from 'practice' then res := 'refused'; code := 'unknown_product';
  elsif v ->> 'status' <> 'success' then res := 'noted'; code := left(regexp_replace(coalesce(v ->> 'errorCode', v ->> 'status'), '[^A-Za-z0-9_]', '', 'g'), 60);
  elsif jsonb_typeof(v -> 'price') is distinct from 'number' or (v ->> 'price')::numeric not between 0.01 and 1000000 or (v ->> 'price')::numeric <> round((v ->> 'price')::numeric, 2) then res := 'refused'; code := 'bad_price';
  elsif v ->> 'currency' is distinct from 'AUD' then res := 'refused'; code := 'not_aud';
  elsif jsonb_typeof(v -> 'confidence') = 'number' and (v ->> 'confidence')::numeric < 0.6 then res := 'refused'; code := 'low_confidence';
  elsif seen is null or seen > now() + interval '5 minutes' then res := 'refused'; code := 'bad_time';
  elsif seen < now() - interval '6 hours' then res := 'noted'; code := 'too_old';
  -- The price has to come from the product's own page. A search result or another page isn't evidence of it.
  elsif pid is distinct from 'practice' and not private.same_page(l.url, v ->> 'sourceUrl') then res := 'refused'; code := 'wrong_page';
  elsif pid = 'practice' or not is_live then res := 'checked'; code := case when is_live then 'practice' else 'test_mode' end;
  elsif exists (select 1 from public.source_items where source_id = src and key = l.id::text and (item ->> 'observed_at')::timestamptz > seen) then res := 'noted'; code := 'newer_price_known';
  else res := 'accepted'; end if;
  if v ->> 'status' = 'success' and code is distinct from 'bad_price' then price := (v ->> 'price')::numeric; c := round(price * 100); end if;

  if res = 'accepted' then
    rrp := case when jsonb_typeof(v -> 'rrp') = 'number' and (v ->> 'rrp')::numeric > price and (v ->> 'rrp')::numeric <= 1000000 then (v ->> 'rrp')::numeric end;
    availability := case regexp_replace(lower(coalesce(v ->> 'availability', '')), '^https?://schema\\.org/|[^a-z]', '', 'g') when 'instock' then 'in_stock' when 'outofstock' then 'out_of_stock' when 'soldout' then 'out_of_stock' when 'preorder' then 'preorder' when 'backorder' then 'backorder' when 'limitedavailability' then 'limited' when 'limited' then 'limited' else 'unknown' end;
    insert into public.source_items as i (source_id, key, url_key, item)
      select src, l.id::text, x.url || case when x.variant_key = '' then '' else '#' || x.variant_key end, jsonb_build_object('url', x.url, 'id', null, 'gtin', null, 'mpn', null, 'title', x.title, 'brand', null, 'imageUrl', null, 'cents', c, 'currency', 'AUD', 'originalCents', round(rrp * 100)::int, 'stock', availability, 'observed_at', seen)
        from public.product_listings x where x.id = l.id
      on conflict (source_id, key) do update set url_key = excluded.url_key, item = excluded.item, seen_at = now();
    update public.data_sources set last_run_at = now(), last_ok_at = now(), last_error = null, items = (select count(*) from public.source_items where source_id = src) where id = src;
    update public.product_listings set next_check_at = now() where id = l.id;
  end if;
  insert into public.supplier_events as e (supplier_id, event_id, listing_id, result, reason, cents, observed_at) values (p_supplier, eid, l.id, res, code, c, seen)
    on conflict (supplier_id, event_id) do update set received_at = now(), times = e.times + 1, listing_id = excluded.listing_id, result = excluded.result, reason = excluded.reason, cents = excluded.cents, observed_at = excluded.observed_at;
  return private.answer(case when res = 'refused' then 422 else 200 end, jsonb_strip_nulls(jsonb_build_object('result', res, 'reason', code)));
end $$;

revoke all on function public.supplier_event(uuid, text, text) from public, anon, authenticated, service_role;
grant execute on function public.supplier_event(uuid, text, text) to anon;
