-- Notas de compra V00
-- Cristian dicta "acabo de comprar X" desde el Atajo (skill Cerebro -> tool save_purchase_note).
-- La nota guarda fecha/hora y lo que dijo; cuando entra el movimiento real (notificación,
-- Mercado Pago, resumen de tarjeta, ticket o gasto manual) se vincula y le agrega el detalle.
-- La nota NO es un movimiento: nunca suma en reportes (evita duplicados).

create table if not exists public.finanzas_notas_compra (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  fecha_hora timestamptz not null default now(),
  fecha_local date not null,
  texto text not null,
  monto numeric(14,2),
  moneda text not null default 'ARS',
  comercio text,
  medio_pago text,
  categoria text,
  subcategoria text,
  cuotas integer,
  fuente text not null default 'atajo',
  estado text not null default 'pendiente'
    check (estado in ('pendiente','a_confirmar','vinculada','huerfana','descartada')),
  movimiento_id uuid references public.finanzas_movimientos(id) on delete set null,
  importado_id uuid references public.finanzas_movimientos_importados(id) on delete set null,
  match_score numeric(5,4),
  match_reason text,
  candidatos jsonb,
  vinculada_en timestamptz
);

create index if not exists finanzas_notas_compra_estado_idx on public.finanzas_notas_compra (estado, fecha_local);
create unique index if not exists finanzas_notas_compra_mov_uq on public.finanzas_notas_compra (movimiento_id) where movimiento_id is not null;
create unique index if not exists finanzas_notas_compra_imp_uq on public.finanzas_notas_compra (importado_id) where importado_id is not null;

alter table public.finanzas_notas_compra enable row level security;
