-- Rùmén dìzǐ (入门弟子): a card on /lineage. Jìmíng dìzǐ (记名弟子): a name
-- under the cards (its popup opens when clicked). Everyone so far is rùmén.
ALTER TABLE disciples ADD COLUMN IF NOT EXISTS rank TEXT NOT NULL DEFAULT 'rumen' CHECK (rank IN ('rumen', 'jiming'));
