import { z } from "zod";
import { guid } from "./ids";
import { academicYear, groupCode, label, subjectCode, universityId } from "./validation";

const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Use HH:MM");
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional();

/** Create/update schemas for institutional data managed by administrators. */
export const ENTITIES = {
  groups: {
    table: "student_groups",
    create: z.strictObject({ group_code: groupCode, name: label(1, 80), academic_year: academicYear, is_active: z.boolean().default(true) }),
  },
  sections: {
    table: "academic_sections",
    create: z.strictObject({ section_number: z.number().int().min(1).max(6), name: label(1, 80).default("Section"), is_active: z.boolean().default(true) }),
  },
  halls: {
    table: "halls",
    create: z.strictObject({
      name: label(1, 80), latitude: z.number().min(-90).max(90), longitude: z.number().min(-180).max(180),
      allowed_radius_meters: z.number().int().min(10).max(500).default(75), max_gps_accuracy_meters: z.number().int().min(10).max(500).default(100), is_active: z.boolean().default(true),
    }),
  },
  subjects: {
    table: "subjects",
    create: z.strictObject({
      code: subjectCode, name: label(2, 120),
      attendance_required_percent: z.number().int().min(0).max(100).default(75), is_active: z.boolean().default(true),
    }),
  },
  schedules: {
    table: "class_schedules",
    create: z.strictObject({
      subject_id: guid, group_id: guid, section_number: z.number().int().min(1).max(6).nullable().optional(), hall_id: guid, weekday: z.number().int().min(0).max(6),
      start_time: time, end_time: time, valid_from: date, valid_to: date,
    }),
  },
} as const;

export type EntityName = keyof typeof ENTITIES;
export const isEntity = (v: string): v is EntityName => v in ENTITIES;

export const enrollSchema = z.strictObject({
  subjectId: guid,
  // Group and section are independent enrollment attributes. A blank field
  // means "leave the existing value unchanged"; a new enrollment needs a group.
  groupId: guid.nullable().optional(),
  sectionNumber: z.number().int().min(1).max(6).nullable().optional(),
  universityIds: z.array(universityId).min(1).max(300),
}).refine((value) => Boolean(value.groupId || value.sectionNumber), {
  message: "Choose a Group, a Section No., or both.",
  path: ["groupId"],
});
export const unenrollSchema = z.strictObject({ subjectId: guid, studentId: guid });
