import { z } from "zod";

export const PullRequestStatusSchema = z.enum([
  "open",
  "no_pr",
  "not_git_repo",
  "no_github_remote",
  "gh_not_installed",
  "gh_not_authenticated",
  "unavailable",
]);
export type PullRequestStatus = z.infer<typeof PullRequestStatusSchema>;

export const PullRequestCheckStateSchema = z.enum([
  "pass",
  "fail",
  "pending",
  "skipped",
  "neutral",
]);
export type PullRequestCheckState = z.infer<typeof PullRequestCheckStateSchema>;

export const PullRequestCheckSchema = z.object({
  id: z.string(),
  name: z.string(),
  state: PullRequestCheckStateSchema,
  summary: z.string().optional(),
  detailsUrl: z.string().optional(),
});
export type PullRequestCheck = z.infer<typeof PullRequestCheckSchema>;

export const PullRequestReviewCommentSchema = z.object({
  id: z.string(),
  author: z.string(),
  body: z.string(),
  createdAt: z.string(),
  url: z.string().optional(),
});
export type PullRequestReviewComment = z.infer<typeof PullRequestReviewCommentSchema>;

export const PullRequestReviewThreadSchema = z.object({
  id: z.string(),
  path: z.string(),
  line: z.number().int().nullable(),
  isResolved: z.boolean(),
  isOutdated: z.boolean(),
  codeSnippet: z.string().optional(),
  comments: z.array(PullRequestReviewCommentSchema),
});
export type PullRequestReviewThread = z.infer<typeof PullRequestReviewThreadSchema>;

export const PullRequestChangedFileSchema = z.object({
  path: z.string(),
  additions: z.number().int().nonnegative(),
  deletions: z.number().int().nonnegative(),
});
export type PullRequestChangedFile = z.infer<typeof PullRequestChangedFileSchema>;

export const PullRequestReviewDecisionSchema = z.enum([
  "APPROVED",
  "CHANGES_REQUESTED",
  "REVIEW_REQUIRED",
]);
export type PullRequestReviewDecision = z.infer<typeof PullRequestReviewDecisionSchema>;

export const PullRequestDetailsSchema = z.object({
  number: z.number().int().positive(),
  title: z.string(),
  url: z.string(),
  state: z.enum(["OPEN", "CLOSED", "MERGED"]),
  isDraft: z.boolean(),
  reviewDecision: PullRequestReviewDecisionSchema.nullable(),
  headRefName: z.string(),
  baseRefName: z.string(),
  additions: z.number().int().nonnegative(),
  deletions: z.number().int().nonnegative(),
  changedFiles: z.number().int().nonnegative(),
  checks: z.array(PullRequestCheckSchema),
  threads: z.array(PullRequestReviewThreadSchema),
  files: z.array(PullRequestChangedFileSchema),
});
export type PullRequestDetails = z.infer<typeof PullRequestDetailsSchema>;

export const WorkspacePullRequestResponseSchema = z.object({
  workspaceId: z.string(),
  branch: z.string().nullable(),
  status: PullRequestStatusSchema,
  fetchedAt: z.string(),
  pr: PullRequestDetailsSchema.nullable(),
});
export type WorkspacePullRequestResponse = z.infer<typeof WorkspacePullRequestResponseSchema>;
