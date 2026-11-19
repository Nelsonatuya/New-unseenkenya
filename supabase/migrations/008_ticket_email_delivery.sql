create table public.ticket_email_deliveries (
  order_id uuid primary key references public.orders(id) on delete cascade,
  status text not null check (status in ('sending','failed','sent')),
  attempt_count int not null default 1 check (attempt_count > 0),
  claimed_at timestamptz not null default now(),
  sent_at timestamptz,
  last_error text
);
alter table public.ticket_email_deliveries enable row level security;
revoke all on public.ticket_email_deliveries from anon, authenticated;
grant all on public.ticket_email_deliveries to service_role;

create function public.claim_ticket_email(p_order_id uuid) returns boolean
language plpgsql security definer set search_path = public as $$
begin
  update ticket_email_deliveries
  set status = 'sending', attempt_count = attempt_count + 1, claimed_at = now(), last_error = null
  where order_id = p_order_id
    and (status = 'failed' or (status = 'sending' and claimed_at < now() - interval '10 minutes'));
  if found then return true; end if;

  insert into ticket_email_deliveries (order_id, status)
  values (p_order_id, 'sending')
  on conflict (order_id) do nothing;
  return found;
end $$;

revoke all on function public.claim_ticket_email(uuid) from public, anon, authenticated;
grant execute on function public.claim_ticket_email(uuid) to service_role;
