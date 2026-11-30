-- =====================================================================
-- Mise à jour 011 : dates de mise en prioritaire des tickets (tableau de bord support, module Z-Prio)
-- À exécuter une seule fois dans Supabase > SQL Editor > New query.
--
-- prio_dates : pour chaque ticket Zendesk prioritaire (tag « ticket_challenge »), la date à laquelle le tag a été
--              ajouté, lue une seule fois dans l'historique Zendesk par la fonction zendesk-tableau (action « prio »).
--              Évite de relire l'historique à chaque chargement du tableau de bord.
--
-- Accès : RLS activée SANS AUCUNE RÈGLE. Seule la fonction zendesk-tableau y accède, avec la clé de service que
-- Supabase lui fournit automatiquement. Ni le site ni les comptes utilisateurs ne peuvent lire ou écrire cette table.
-- =====================================================================

create table if not exists public.prio_dates (
  ticket_id   bigint primary key,          -- identifiant du ticket Zendesk
  prio_depuis timestamptz not null         -- date d'ajout du tag ticket_challenge (historique Zendesk)
);

alter table public.prio_dates enable row level security;

comment on table public.prio_dates is
  'Tableau de bord support (Z-Prio) : date d''ajout du tag ticket_challenge par ticket Zendesk. Écrite et lue par la fonction zendesk-tableau seule (RLS sans règle).';
