-- Frame check of series before main channels (children on screen).
ALTER TABLE "Series" ADD COLUMN "frameCheckAt" TIMESTAMP(3), ADD COLUMN "frameCheck" TEXT;
