CREATE TABLE IF NOT EXISTS `sector_valuation` (
  `id` integer PRIMARY KEY AUTOINCREMENT,
  `sector_key` text NOT NULL,
  `date` text NOT NULL,
  `kind` text NOT NULL,
  `trailing_pe` real,
  `forward_pe_siblis` real,
  `implied_growth` real,
  `growth_1y` real,
  `growth_3y` real,
  `growth_5y` real,
  `source` text NOT NULL DEFAULT ''
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `sector_valuation_key_date_kind` ON `sector_valuation` (`sector_key`, `date`, `kind`);
