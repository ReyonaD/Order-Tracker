-- Design files now come from one Dropbox folder per Etsy page; remember which one.
ALTER TABLE "EmbDesignFile" ADD COLUMN "kind" TEXT NOT NULL DEFAULT 'EMBROIDERY';
CREATE INDEX "EmbDesignFile_kind_orderNumber_idx" ON "EmbDesignFile"("kind", "orderNumber");
