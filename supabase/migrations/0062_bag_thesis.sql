-- 0062_bag_thesis.sql
--
-- Why a Bag is built the way it is, in its creator's words ("Strategy logic" on the create page). Display text only:
-- it is not part of the recipe, so it changes no hash. Additive, safe to run more than once.

alter table bags add column if not exists thesis text not null default '';

notify pgrst, 'reload schema';
