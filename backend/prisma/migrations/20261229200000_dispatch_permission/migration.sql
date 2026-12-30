-- Dispatch screen permission (per account; default off)
ALTER TABLE "User" ADD COLUMN "canDispatch" BOOLEAN NOT NULL DEFAULT false;
