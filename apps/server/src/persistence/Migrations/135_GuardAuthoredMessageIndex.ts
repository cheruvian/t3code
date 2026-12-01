import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`DROP INDEX orchestration_v2_messages_latest_authored_idx`;
  yield* sql`
    CREATE INDEX orchestration_v2_messages_latest_authored_idx
    ON orchestration_v2_projection_messages(thread_id, updated_at DESC, message_id DESC)
    WHERE role = 'user' AND json_valid(payload_json) AND json_extract(payload_json, '$.createdBy') = 'user'
  `;
});
