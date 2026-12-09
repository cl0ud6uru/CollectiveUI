DROP INDEX "skills_owner_slug_idx";--> statement-breakpoint
-- Older admins could create a second, invisible skill with the same slug on another person's bot.
-- Keep the previously visible command and retain the other procedures under unused names.
DO $$
DECLARE
  duplicate_skill record;
  suffix integer;
  new_slug text;
BEGIN
  FOR duplicate_skill IN
    SELECT id, bot_id, slug FROM (
      SELECT s.*, row_number() OVER (
        PARTITION BY s.bot_id, s.slug ORDER BY (s.owner_id = b.owner_id) DESC, s.created_at, s.id
      ) AS position
      FROM skills s JOIN bots b ON b.id = s.bot_id
    ) ranked WHERE position > 1 ORDER BY bot_id, slug, id
  LOOP
    suffix := 2;
    LOOP
      new_slug := duplicate_skill.slug || '-' || suffix;
      EXIT WHEN NOT EXISTS (SELECT 1 FROM skills WHERE bot_id = duplicate_skill.bot_id AND slug = new_slug);
      suffix := suffix + 1;
    END LOOP;
    UPDATE skills SET slug = new_slug, version = version + 1 WHERE id = duplicate_skill.id;
  END LOOP;
END $$;
--> statement-breakpoint
UPDATE skills s SET owner_id = b.owner_id, version = s.version + 1
FROM bots b WHERE s.bot_id = b.id AND s.owner_id <> b.owner_id;
--> statement-breakpoint
CREATE UNIQUE INDEX "skills_bot_slug_idx" ON "skills" USING btree ("bot_id","slug") WHERE "skills"."bot_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "skills_shared_slug_idx" ON "skills" USING btree ("owner_id","slug") WHERE "skills"."bot_id" is null;
