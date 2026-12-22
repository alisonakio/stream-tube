import { MigrationInterface, QueryRunner } from 'typeorm';

export class CreateVideos1797980945189 implements MigrationInterface {
  name = 'CreateVideos1797980945189';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE TYPE "public"."video_processing_status" AS ENUM('uploading', 'processing', 'ready', 'failed')`,
    );
    await queryRunner.query(
      `CREATE TYPE "public"."video_publication_status" AS ENUM('draft')`,
    );
    await queryRunner.query(
      `CREATE TABLE "videos" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "public_id" character varying(11) NOT NULL, "channel_id" uuid NOT NULL, "title" character varying(100) NOT NULL, "description" text, "original_filename" character varying(255) NOT NULL, "declared_size_bytes" bigint NOT NULL, "declared_mime_type" character varying(50) NOT NULL, "processing_status" "public"."video_processing_status" NOT NULL DEFAULT 'uploading', "publication_status" "public"."video_publication_status" NOT NULL DEFAULT 'draft', "storage_key" character varying(255) NOT NULL, "multipart_upload_id" character varying(255), "thumbnail_key" character varying(255), "duration_seconds" numeric(12,3), "width" integer, "height" integer, "video_codec" character varying(50), "audio_codec" character varying(50), "container" character varying(50), "bitrate" bigint, "size_bytes" bigint, "failure_reason" character varying(100), "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updated_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "UQ_39a1f0fe7991162aace659078ec" UNIQUE ("public_id"), CONSTRAINT "PK_e4c86c0cf95aff16e9fb8220f6b" PRIMARY KEY ("id"))`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_023a8e4f3f1a34ff3d8ca04a4c" ON "videos" ("channel_id") `,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_8bcec1c46e7285dd2a30ea58a2" ON "videos" ("processing_status", "updated_at") `,
    );
    await queryRunner.query(
      `ALTER TABLE "videos" ADD CONSTRAINT "FK_023a8e4f3f1a34ff3d8ca04a4cc" FOREIGN KEY ("channel_id") REFERENCES "channels"("id") ON DELETE NO ACTION ON UPDATE NO ACTION`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "videos" DROP CONSTRAINT "FK_023a8e4f3f1a34ff3d8ca04a4cc"`,
    );
    await queryRunner.query(
      `DROP INDEX "public"."IDX_8bcec1c46e7285dd2a30ea58a2"`,
    );
    await queryRunner.query(
      `DROP INDEX "public"."IDX_023a8e4f3f1a34ff3d8ca04a4c"`,
    );
    await queryRunner.query(`DROP TABLE "videos"`);
    await queryRunner.query(`DROP TYPE "public"."video_publication_status"`);
    await queryRunner.query(`DROP TYPE "public"."video_processing_status"`);
  }
}
