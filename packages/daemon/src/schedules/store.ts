/** One private JSON file per schedule in `<home>/schedules/`. */
import { mkdir, readdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { ScheduleSchema, type Schedule } from "@gomsoon/protocol";
import { isEnoentError, writePrivateJsonAtomic } from "../relay/private-files.js";

export interface ScheduleStore {
  load(): Promise<Schedule[]>;
  save(schedule: Schedule): Promise<void>;
  remove(id: string): Promise<void>;
}

export function createScheduleStore(dir: string): ScheduleStore {
  const file = (id: string) => path.join(dir, `${id}.json`);
  return {
    async load() {
      let names: string[];
      try {
        names = await readdir(dir);
      } catch (error) {
        if (isEnoentError(error)) return [];
        throw error;
      }
      const schedules: Schedule[] = [];
      for (const name of names.sort()) {
        if (!/^sch-[a-f0-9]+\.json$/.test(name)) continue;
        try {
          const parsed = ScheduleSchema.parse(
            JSON.parse(await readFile(path.join(dir, name), "utf8")),
          );
          if (name !== `${parsed.id}.json`) throw new Error("The file holds another schedule");
          schedules.push(parsed);
        } catch (error) {
          // Left on disk so that nothing is lost; the other schedules still run.
          console.warn(`[gomsoon] skipping the unreadable schedule ${name}:`, error);
        }
      }
      return schedules;
    },
    async save(schedule) {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await writePrivateJsonAtomic(file(schedule.id), schedule);
    },
    async remove(id) {
      await rm(file(id), { force: true });
    },
  };
}
