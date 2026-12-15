"use client";

/* eslint-disable react-hooks/exhaustive-deps */

import { useEffect, useState, useRef } from "react";
import { useParams, useRouter } from "next/navigation";
import { createClient } from "@/lib/supabase/client";
import {
  Card,
  CardHeader,
  CardContent,
  CardTitle,
  Button,
  Alert,
  Spinner,
  Badge,
  Textarea,
  Label,
} from "@/components/ui";
import { QuizTimer, useQuizTimer } from "@/components/quiz/quiz-timer";
import { formatScorePercentage } from "@/lib/grading";
import {
  gradeQuizAnswers,
  safeParseAnswer,
  toPercentage,
} from "@/lib/quiz-grading";
import {
  CheckCircle,
  AlertCircle,
  ArrowLeft,
  ArrowRight,
  Send,
  Upload,
  FileText,
  X,
  Paperclip,
  Clock,
} from "lucide-react";
import {
  attemptAvailability,
  attemptRefusalMessage,
} from "@/lib/assignment-availability";
import { questionOutcome, parseManualGrades } from "@/lib/question-outcome";

interface Question {
  id: string;
  question_text: string;
  question_type: "multiple_choice" | "true_false" | "matching" | "short_answer" | null;
  options: string[];
  points: number | null;
  order_index: number | null;
  // Only fetched once the quiz is over — see loadReview.
  correct_answer?: unknown;
  explanation?: string | null;
  /** Questions the instructor struck from the test. Only fetched for review. */
  is_excluded?: boolean | null;
}

interface Assignment {
  id: string;
  title: string;
  description: string | null;
  instructions: string | null;
  type: "quiz" | "written" | "skill_checklist" | "discussion" | null;
  points_possible: number | null;
  // jsonb; narrowed where it is read, the way the instructor edit form does.
  settings: unknown;
  time_limit_minutes: number | null;
  attempts_allowed: number | null;
  due_date: string | null;
  // Both already came back from the select("*") below; they were absent from
  // this interface, which is why the page could not gate on the window.
  available_from: string | null;
  is_published: boolean | null;
}

interface Submission {
  id: string;
  attempt_number: number | null;
  status: string | null;
  // The instructor's manual marks on short answers live here, under
  // question_grades. Already returned by the select("*") below.
  feedback?: unknown;
  raw_score: number | null;
  final_score: number | null;
  submitted_at: string | null;
  content: unknown;
}

interface UploadedFile {
  name: string;
  size: number;
  type: string;
  path: string;
}

export default function AssignmentPage() {
  const params = useParams();
  const router = useRouter();
  const _courseId = params.courseId as string;
  const assignmentId = params.assignmentId as string;
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [assignment, setAssignment] = useState<Assignment | null>(null);
  const [questions, setQuestions] = useState<Question[]>([]);
  const [previousSubmissions, setPreviousSubmissions] = useState<Submission[]>([]);
  // The attempt being reviewed, with the correct answers fetched alongside.
  const [reviewing, setReviewing] = useState<{
    submission: Submission;
    questions: Question[];
    answers: Record<string, number | string>;
  } | null>(null);
  const [reviewError, setReviewError] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Quiz state
  const [isStarted, setIsStarted] = useState(false);
  const [currentQuestionIndex, setCurrentQuestionIndex] = useState(0);
  const [answers, setAnswers] = useState<Record<string, number | string>>({});
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [submissionResult, setSubmissionResult] = useState<{
    score: number;
    total: number;
    percentage: number;
    pendingCount: number;
  } | null>(null);

  // Quiz timer hook - initialize with 0, will be set when quiz starts
  const quizTimer = useQuizTimer(assignment?.time_limit_minutes ? assignment.time_limit_minutes * 60 : 0);

  // Written assignment state
  const [writtenContent, setWrittenContent] = useState("");
  const [uploadedFiles, setUploadedFiles] = useState<UploadedFile[]>([]);
  const [isUploading, setIsUploading] = useState(false);
  const [writtenSubmitted, setWrittenSubmitted] = useState(false);

  useEffect(() => {
    fetchAssignment();
  }, [assignmentId]);

  // Handle time up - auto submit quiz
  useEffect(() => {
    if (quizTimer.isTimeUp && isStarted && assignment?.type === "quiz") {
      handleSubmit();
    }
  }, [quizTimer.isTimeUp, isStarted]);

  const fetchAssignment = async () => {
    const supabase = createClient();

    try {
      const {
        data: { user },
      } = await supabase.auth.getUser();

      if (!user) return;

      // Fetch assignment
      const { data: assignmentData, error: assignmentError } = await supabase
        .from("assignments")
        .select("*")
        .eq("id", assignmentId)
        .single();

      if (assignmentError) throw assignmentError;
      setAssignment(assignmentData);

      // Fetch questions if it's a quiz
      if (assignmentData.type === "quiz") {
        const { data: questionsData } = await supabase
          .from("quiz_questions")
          .select("*")
          .eq("assignment_id", assignmentId)
          .order("order_index");

        if (questionsData) {
          setQuestions(
            questionsData.map((q) => ({
              ...q,
              options: typeof q.options === "string" ? JSON.parse(q.options) : q.options || [],
            }))
          );
        }
      }

      // Fetch previous submissions
      const { data: submissionsData } = await supabase
        .from("submissions")
        .select("*")
        .eq("assignment_id", assignmentId)
        .eq("student_id", user.id)
        .order("attempt_number", { ascending: false });

      if (submissionsData) {
        setPreviousSubmissions(submissionsData);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load assignment");
    } finally {
      setIsLoading(false);
    }
  };

  /**
   * Open a finished attempt for review.
   *
   * correct_answer and explanation are deliberately not fetched with the quiz
   * itself — they would sit in the browser while the student is still taking
   * it. They are only read here, after the attempt is submitted, and only when
   * the instructor has left "show correct answers" on.
   */
  const loadReview = async (submission: Submission) => {
    setReviewError(null);
    const supabase = createClient();

    const { data: questionRows, error } = await supabase
      .from("quiz_questions")
      .select("id, question_text, question_type, options, points, order_index, correct_answer, explanation, is_excluded")
      .eq("assignment_id", assignmentId)
      .order("order_index");

    if (error) {
      setReviewError("Could not load the answers for this attempt.");
      return;
    }

    let parsedContent: unknown = submission.content;
    if (typeof parsedContent === "string") {
      try {
        parsedContent = JSON.parse(parsedContent);
      } catch {
        parsedContent = {};
      }
    }
    const answers =
      parsedContent && typeof parsedContent === "object" && "answers" in parsedContent
        ? ((parsedContent as { answers?: Record<string, number | string> }).answers ?? {})
        : {};

    setReviewing({
      submission,
      answers,
      questions: (questionRows || []).map((q) => ({
        ...q,
        options: typeof q.options === "string" ? JSON.parse(q.options) : q.options || [],
      })) as Question[],
    });
  };

  const handleStartQuiz = () => {
    setIsStarted(true);
    if (assignment?.time_limit_minutes) {
      quizTimer.reset();
    }
  };

  const handleStartWritten = () => {
    setIsStarted(true);
  };

  const handleAnswerSelect = (questionId: string, answer: number | string) => {
    setAnswers((prev) => ({ ...prev, [questionId]: answer }));
  };

  const handleFileUpload = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const files = event.target.files;
    if (!files || files.length === 0) return;

    setIsUploading(true);
    const supabase = createClient();

    try {
      const {
        data: { user },
      } = await supabase.auth.getUser();

      if (!user) throw new Error("Not authenticated");

      for (const file of Array.from(files)) {
        // Check file size (max 10MB)
        if (file.size > 10 * 1024 * 1024) {
          throw new Error(`File ${file.name} is too large. Maximum size is 10MB.`);
        }

        const fileExt = file.name.split(".").pop();
        const fileName = `${user.id}/${assignmentId}/${Date.now()}-${Math.random().toString(36).substring(7)}.${fileExt}`;

        const { error: uploadError } = await supabase.storage
          .from("submissions")
          .upload(fileName, file);

        if (uploadError) throw uploadError;

        setUploadedFiles((prev) => [
          ...prev,
          {
            name: file.name,
            size: file.size,
            type: file.type,
            path: fileName,
          },
        ]);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to upload file");
    } finally {
      setIsUploading(false);
      if (fileInputRef.current) {
        fileInputRef.current.value = "";
      }
    }
  };

  const handleRemoveFile = async (filePath: string) => {
    const supabase = createClient();

    try {
      await supabase.storage.from("submissions").remove([filePath]);
      setUploadedFiles((prev) => prev.filter((f) => f.path !== filePath));
    } catch (err) {
      console.error("Failed to remove file:", err);
    }
  };

  const handleSubmit = async () => {
    if (!assignment) return;

    setIsSubmitting(true);
    const supabase = createClient();

    try {
      const {
        data: { user },
      } = await supabase.auth.getUser();

      if (!user) throw new Error("Not authenticated");

      // Get user's tenant
      const { data: profile } = await supabase
        .from("users")
        .select("tenant_id")
        .eq("id", user.id)
        .single();

      if (!profile?.tenant_id) throw new Error("No tenant found");

      // Calculate score for quiz
      let score = 0;
      let totalPoints = 0;
      let pendingQuestionIds: string[] = [];

      if (assignment.type === "quiz") {
        // Fetch all correct answers in a single query (instead of N+1 per question)
        const { data: allAnswers } = await supabase
          .from("quiz_questions")
          .select("id, correct_answer")
          .eq("assignment_id", assignmentId);

        const answerMap = new Map(
          (allAnswers || []).map((a) => [
            a.id,
            // A plain short-answer string is not valid JSON, so JSON.parse
            // would throw on it and take the whole submission down with it.
            typeof a.correct_answer === "string"
              ? safeParseAnswer(a.correct_answer)
              : a.correct_answer,
          ])
        );

        const graded = gradeQuizAnswers(questions, answers, answerMap);
        score = graded.score;
        totalPoints = graded.totalPoints;
        pendingQuestionIds = graded.pendingQuestionIds;
      }

      const attemptNumber = previousSubmissions.length + 1;

      // Build content based on assignment type
      let content;
      if (assignment.type === "quiz") {
        content = JSON.stringify({ answers });
      } else if (assignment.type === "written") {
        content = JSON.stringify({
          text: writtenContent,
          files: uploadedFiles
        });
      }

      // Calculate percentage score for quiz (final_score should be 0-100 percentage)
      const percentageScore = toPercentage(score, totalPoints);

      // A short answer the system could not match is the instructor's to judge,
      // so the quiz is not finished being graded. Leaving final_score empty and
      // the status at 'submitted' is what puts it in the instructor's grading
      // queue (usePendingSubmissions filters on exactly that status); writing a
      // percentage here would publish a score that ignores the pending marks.
      const awaitingReview = assignment.type === "quiz" && pendingQuestionIds.length > 0;

      // Create submission
      const { data: createdSubmission, error: submitError } = await supabase
        .from("submissions")
        .insert({
          tenant_id: profile.tenant_id,
          assignment_id: assignmentId,
          student_id: user.id,
          attempt_number: attemptNumber,
          content,
          file_urls: uploadedFiles.length > 0 ? JSON.stringify(uploadedFiles) : null,
          submitted_at: new Date().toISOString(),
          status: assignment.type === "quiz" && !awaitingReview ? "graded" : "submitted",
          // raw_score carries the auto-graded points either way, so the
          // instructor starts from what the system already established.
          raw_score: assignment.type === "quiz" ? score : null,
          // final_score is POINTS, not a percentage. Every reader divides it by
          // assignments.points_possible to get a percentage — the student grade
          // list, the gradebook and the v1 API all do — so storing a percentage
          // here made a 1-of-7 quiz render as "14.0 / 7". This path was the only
          // writer in the codebase using the other unit.
          final_score: awaitingReview || assignment.type !== "quiz" ? null : score,
        })
        .select("id")
        .single();

      if (submitError) throw submitError;

      // Fire-and-forget plagiarism check for written submissions with enough text.
      // The server-side check also indexes this submission as a source for
      // future cross-submission comparison.
      if (
        assignment.type === "written" &&
        writtenContent &&
        writtenContent.split(/\s+/).filter((w) => w.length > 0).length >= 30 &&
        createdSubmission?.id
      ) {
        fetch("/api/plagiarism/check", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ submission_id: createdSubmission.id }),
        }).catch(() => {});
      }

      if (assignment.type === "quiz") {
        setSubmissionResult({
          score,
          total: totalPoints,
          percentage: percentageScore,
          pendingCount: pendingQuestionIds.length,
        });
      } else if (assignment.type === "written") {
        setWrittenSubmitted(true);
      }

      setIsStarted(false);

      // Pull the attempt list forward so "Review Answers" opens the attempt
      // just submitted rather than the one before it, and so the attempts
      // remaining count is right if they go back.
      await fetchAssignment();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to submit");
    } finally {
      setIsSubmitting(false);
    }
  };

  const formatFileSize = (bytes: number) => {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  };

  if (isLoading) {
    return (
      <div className="flex items-center justify-center h-64">
        <Spinner size="lg" />
      </div>
    );
  }

  if (error) {
    return (
      <Alert variant="error">
        {error}
      </Alert>
    );
  }

  if (!assignment) {
    return <div>Assignment not found</div>;
  }

  // The real gate is the submissions INSERT policy in the database; this mirrors
  // it so the student gets a date instead of a row-level-security error, and so
  // no screen offers a Start or Try Again the server is going to refuse. Keep in
  // step with can_student_submit() in SQL.
  const availability = attemptAvailability({
    isPublished: assignment.is_published,
    availableFrom: assignment.available_from,
    dueDate: assignment.due_date,
    attemptsAllowed: assignment.attempts_allowed,
    attemptsUsed: previousSubmissions.length,
  });
  const canAttempt = availability.allowed;
  const refusal = attemptRefusalMessage(availability, (d) =>
    d.toLocaleString(undefined, {
      weekday: "long",
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    })
  );

  // Show written assignment submission success
  if (writtenSubmitted) {
    return (
      <div className="max-w-2xl mx-auto space-y-6">
        <Card>
          <CardContent className="p-8 text-center">
            <div className="w-20 h-20 mx-auto mb-4 rounded-full flex items-center justify-center bg-success/20">
              <CheckCircle className="h-10 w-10 text-success" />
            </div>
            <h2 className="text-2xl font-bold mb-2">Submission Received!</h2>
            <p className="text-muted-foreground mb-6">
              Your assignment has been submitted successfully. Your instructor will review and grade it soon.
            </p>
            <Button variant="outline" onClick={() => router.back()}>
              <ArrowLeft className="h-4 w-4 mr-2" />
              Back to Course
            </Button>
          </CardContent>
        </Card>
      </div>
    );
  }

  // Reviewing a finished attempt
  if (reviewing) {
    const { submission, questions: reviewQuestions, answers: reviewAnswers } = reviewing;

    return (
      <div className="max-w-3xl mx-auto space-y-6">
        <Button variant="ghost" onClick={() => setReviewing(null)}>
          <ArrowLeft className="h-4 w-4 mr-2" />
          Back
        </Button>

        <Card>
          <CardHeader>
            <CardTitle>
              {assignment.title} — Attempt {submission.attempt_number ?? 1}
            </CardTitle>
            <p className="text-sm text-muted-foreground">
              {submission.raw_score !== null && assignment.points_possible
                ? `${submission.raw_score} of ${assignment.points_possible} points`
                : "Awaiting grading"}
            </p>
          </CardHeader>
        </Card>

        {reviewQuestions.map((question, index) => {
          const given = reviewAnswers[question.id];
          const expected =
            typeof question.correct_answer === "string"
              ? safeParseAnswer(question.correct_answer)
              : question.correct_answer;

          // Previously this decided correctness on its own and never looked at
          // the instructor's marks, so a short answer that had been graded by
          // hand still read "Awaiting instructor" to the student for good.
          const outcome = questionOutcome({
            questionId: question.id,
            questionType: question.question_type,
            correctAnswer: question.correct_answer,
            points: question.points,
            isExcluded: question.is_excluded,
            studentAnswer: given,
            manualGrades: parseManualGrades(submission.feedback),
          });

          const label = (value: unknown) =>
            typeof value === "number" ? question.options?.[value] ?? `Option ${value + 1}` : String(value ?? "");

          return (
            <Card key={question.id}>
              <CardHeader>
                <div className="flex items-start justify-between gap-3">
                  <CardTitle className="text-base">
                    {index + 1}. {question.question_text}
                  </CardTitle>
                  {outcome.status === "excluded" ? (
                    <Badge variant="secondary" className="shrink-0">
                      Not counted
                    </Badge>
                  ) : outcome.status === "pending" ? (
                    <Badge variant="secondary" className="shrink-0">Awaiting instructor</Badge>
                  ) : outcome.status === "correct" ? (
                    <Badge variant="success" className="shrink-0">Correct</Badge>
                  ) : outcome.status === "partial" ? (
                    <Badge variant="warning" className="shrink-0">
                      Partial credit &mdash; {outcome.pointsAwarded} of {outcome.maxPoints}
                    </Badge>
                  ) : (
                    <Badge variant="warning" className="shrink-0">Incorrect</Badge>
                  )}
                </div>
              </CardHeader>
              <CardContent className="space-y-3">
                <div>
                  <p className="text-sm text-muted-foreground mb-1">Your answer</p>
                  <p className="text-sm p-3 rounded-md bg-muted/50 whitespace-pre-wrap">
                    {given === undefined || String(given).trim() === "" ? (
                      <span className="italic text-muted-foreground">Left blank</span>
                    ) : (
                      label(given)
                    )}
                  </p>
                </div>

                {(outcome.status === "incorrect" || outcome.status === "partial") && (
                  <div>
                    <p className="text-sm text-muted-foreground mb-1">Correct answer</p>
                    <p className="text-sm p-3 rounded-md bg-success/5 border border-success/20 whitespace-pre-wrap">
                      {label(expected)}
                    </p>
                  </div>
                )}

                {question.explanation && (
                  <div>
                    <p className="text-sm text-muted-foreground mb-1">Explanation</p>
                    <p className="text-sm">{question.explanation}</p>
                  </div>
                )}
              </CardContent>
            </Card>
          );
        })}
      </div>
    );
  }

  // Show quiz results after submission
  if (submissionResult) {
    // A percentage shown while short answers are still unmarked is not this
    // student's score — it is the score they would have if every pending answer
    // were wrong. Showing it would read as a fail they have not been given.
    const awaitingReview = submissionResult.pendingCount > 0;

    return (
      <div className="max-w-2xl mx-auto space-y-6">
        <Card>
          <CardContent className="p-8 text-center">
            <div className={`w-20 h-20 mx-auto mb-4 rounded-full flex items-center justify-center ${
              awaitingReview
                ? "bg-info/20"
                : submissionResult.percentage >= 70
                  ? "bg-success/20"
                  : "bg-warning/20"
            }`}>
              {awaitingReview ? (
                <Clock className="h-10 w-10 text-info" />
              ) : submissionResult.percentage >= 70 ? (
                <CheckCircle className="h-10 w-10 text-success" />
              ) : (
                <AlertCircle className="h-10 w-10 text-warning" />
              )}
            </div>

            {awaitingReview ? (
              <>
                <h2 className="text-2xl font-bold mb-2">Quiz Submitted</h2>
                <p className="text-muted-foreground mb-4">
                  {submissionResult.pendingCount} written{" "}
                  {submissionResult.pendingCount === 1 ? "answer needs" : "answers need"}{" "}
                  to be marked by your instructor, so your score is not final yet.
                </p>
                <p className="text-sm text-muted-foreground mb-6">
                  {submissionResult.score} of {submissionResult.total} points have been
                  graded automatically so far.
                </p>
              </>
            ) : (
              <>
                <h2 className="text-2xl font-bold mb-2">Quiz Completed!</h2>
                <p className="text-muted-foreground mb-4">
                  You scored {submissionResult.score} out of {submissionResult.total} points
                </p>
                <div className="text-4xl font-bold mb-6">
                  {submissionResult.percentage}%
                </div>
              </>
            )}
            <div className="flex gap-4 justify-center flex-wrap">
              <Button variant="outline" onClick={() => router.back()}>
                <ArrowLeft className="h-4 w-4 mr-2" />
                Back to Course
              </Button>
              {((assignment.settings as { show_correct_answers?: boolean } | null)
                ?.show_correct_answers ?? true) &&
                previousSubmissions.length > 0 && (
                  <Button
                    variant="outline"
                    onClick={() => loadReview(previousSubmissions[0])}
                  >
                    <FileText className="h-4 w-4 mr-2" />
                    Review Answers
                  </Button>
                )}
              {canAttempt && (
                <Button onClick={() => {
                  setSubmissionResult(null);
                  setAnswers({});
                  setCurrentQuestionIndex(0);
                  quizTimer.reset();
                  fetchAssignment();
                }}>
                  Try Again
                </Button>
              )}
            </div>
          </CardContent>
        </Card>
      </div>
    );
  }

  // Written assignment in progress
  if (isStarted && assignment.type === "written") {
    return (
      <div className="max-w-3xl mx-auto space-y-6">
        <div className="flex items-center justify-between">
          <Button variant="ghost" onClick={() => setIsStarted(false)}>
            <ArrowLeft className="h-4 w-4 mr-2" />
            Back
          </Button>
          <Badge>{assignment.type}</Badge>
        </div>

        <Card>
          <CardHeader>
            <CardTitle>{assignment.title}</CardTitle>
            {assignment.instructions && (
              <p className="text-sm text-muted-foreground mt-2">{assignment.instructions}</p>
            )}
          </CardHeader>
          <CardContent className="space-y-6">
            {/* Text Editor */}
            <div>
              <label className="block text-sm font-medium mb-2">Your Response</label>
              <Textarea
                value={writtenContent}
                onChange={(e) => setWrittenContent(e.target.value)}
                placeholder="Write your response here..."
                rows={12}
                className="w-full"
              />
              <p className="text-xs text-muted-foreground mt-2">
                {writtenContent.length} characters
              </p>
            </div>

            {/* File Upload */}
            <div>
              <label className="block text-sm font-medium mb-2">Attachments</label>
              <div className="border-2 border-dashed rounded-lg p-6 text-center">
                <input
                  ref={fileInputRef}
                  type="file"
                  multiple
                  onChange={handleFileUpload}
                  className="hidden"
                  accept=".pdf,.doc,.docx,.txt,.png,.jpg,.jpeg"
                />
                <Paperclip className="h-8 w-8 mx-auto mb-2 text-muted-foreground" />
                <p className="text-sm text-muted-foreground mb-2">
                  Drag and drop files here, or
                </p>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => fileInputRef.current?.click()}
                  disabled={isUploading}
                >
                  {isUploading ? (
                    <>
                      <Spinner size="sm" className="mr-2" />
                      Uploading...
                    </>
                  ) : (
                    <>
                      <Upload className="h-4 w-4 mr-2" />
                      Browse Files
                    </>
                  )}
                </Button>
                <p className="text-xs text-muted-foreground mt-2">
                  Max file size: 10MB. Supported: PDF, DOC, DOCX, TXT, PNG, JPG
                </p>
              </div>

              {/* Uploaded Files List */}
              {uploadedFiles.length > 0 && (
                <div className="mt-4 space-y-2">
                  {uploadedFiles.map((file) => (
                    <div
                      key={file.path}
                      className="flex items-center justify-between p-3 bg-muted rounded-lg"
                    >
                      <div className="flex items-center gap-3">
                        <FileText className="h-5 w-5 text-muted-foreground" />
                        <div>
                          <p className="text-sm font-medium">{file.name}</p>
                          <p className="text-xs text-muted-foreground">
                            {formatFileSize(file.size)}
                          </p>
                        </div>
                      </div>
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => handleRemoveFile(file.path)}
                      >
                        <X className="h-4 w-4" />
                      </Button>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Submit Button */}
            <div className="flex justify-end">
              <Button
                onClick={handleSubmit}
                isLoading={isSubmitting}
                disabled={!writtenContent.trim() && uploadedFiles.length === 0}
              >
                <Send className="h-4 w-4 mr-2" />
                Submit Assignment
              </Button>
            </div>
          </CardContent>
        </Card>
      </div>
    );
  }

  // Quiz in progress
  if (isStarted && assignment.type === "quiz") {
    const currentQuestion = questions[currentQuestionIndex];
    const progress = ((currentQuestionIndex + 1) / questions.length) * 100;

    // True/False questions are sometimes stored without explicit options, so
    // supply them rather than rendering an empty question.
    const answerOptions =
      currentQuestion.question_type === "true_false" &&
      currentQuestion.options.length === 0
        ? ["True", "False"]
        : currentQuestion.options;

    return (
      <div className="max-w-3xl mx-auto space-y-6">
        {/* Timer & Progress */}
        <div className="flex items-center justify-between">
          <div className="text-sm text-muted-foreground">
            Question {currentQuestionIndex + 1} of {questions.length}
          </div>
          {assignment?.time_limit_minutes && (
            <QuizTimer
              totalSeconds={assignment.time_limit_minutes * 60}
              onTimeUp={quizTimer.handleTimeUp}
              onTick={quizTimer.handleTick}
              isPaused={quizTimer.isPaused}
              warningThreshold={300}
              criticalThreshold={60}
            />
          )}
        </div>

        {/* Progress bar */}
        <div className="h-2 bg-muted rounded-full overflow-hidden">
          <div
            className="h-full bg-primary transition-all"
            style={{ width: `${progress}%` }}
          />
        </div>

        {/* Question Card */}
        <Card>
          <CardHeader>
            <div className="flex items-center justify-between">
              <Badge variant="outline">{currentQuestion.points} points</Badge>
            </div>
            <CardTitle className="text-xl mt-4">{currentQuestion.question_text}</CardTitle>
          </CardHeader>
          <CardContent>
            {/* Short answer takes free text. This page used to render every
                question as a list of options regardless of question_type, so a
                short-answer question showed up as blank option buttons. */}
            {currentQuestion.question_type === "short_answer" ? (
              <div className="space-y-2">
                <Label htmlFor={`answer-${currentQuestion.id}`}>Your answer</Label>
                <Textarea
                  id={`answer-${currentQuestion.id}`}
                  value={
                    typeof answers[currentQuestion.id] === "string"
                      ? (answers[currentQuestion.id] as string)
                      : ""
                  }
                  onChange={(e) =>
                    handleAnswerSelect(currentQuestion.id, e.target.value)
                  }
                  placeholder="Type your answer..."
                  rows={4}
                />
              </div>
            ) : (
              <div className="space-y-3">
                {answerOptions.length === 0 ? (
                  <p className="text-sm text-muted-foreground">
                    This question has no answer options yet. Let your instructor know.
                  </p>
                ) : (
                  answerOptions.map((option, index) => (
                    <button
                      key={index}
                      onClick={() => handleAnswerSelect(currentQuestion.id, index)}
                      className={`w-full p-4 text-left rounded-lg border-2 transition-all ${
                        answers[currentQuestion.id] === index
                          ? "border-primary bg-primary/5"
                          : "border-muted hover:border-primary/50"
                      }`}
                    >
                      <div className="flex items-center gap-3">
                        <div className={`w-6 h-6 rounded-full border-2 flex items-center justify-center ${
                          answers[currentQuestion.id] === index
                            ? "border-primary bg-primary text-white"
                            : "border-muted"
                        }`}>
                          {answers[currentQuestion.id] === index && (
                            <CheckCircle className="h-4 w-4" />
                          )}
                        </div>
                        <span>{option}</span>
                      </div>
                    </button>
                  ))
                )}
              </div>
            )}
          </CardContent>
        </Card>

        {/* Navigation */}
        <div className="flex items-center justify-between">
          <Button
            variant="outline"
            onClick={() => setCurrentQuestionIndex((prev) => prev - 1)}
            disabled={currentQuestionIndex === 0}
          >
            <ArrowLeft className="h-4 w-4 mr-2" />
            Previous
          </Button>

          {currentQuestionIndex === questions.length - 1 ? (
            <Button onClick={handleSubmit} isLoading={isSubmitting}>
              <Send className="h-4 w-4 mr-2" />
              Submit Quiz
            </Button>
          ) : (
            <Button
              onClick={() => setCurrentQuestionIndex((prev) => prev + 1)}
            >
              Next
              <ArrowRight className="h-4 w-4 ml-2" />
            </Button>
          )}
        </div>

        {/* Question Navigator */}
        <Card>
          <CardContent className="p-4">
            <p className="text-sm text-muted-foreground mb-3">Question Navigator</p>
            <div className="flex flex-wrap gap-2">
              {questions.map((q, index) => (
                <button
                  key={q.id}
                  onClick={() => setCurrentQuestionIndex(index)}
                  className={`w-8 h-8 rounded-lg text-sm font-medium transition-all ${
                    currentQuestionIndex === index
                      ? "bg-primary text-white"
                      : answers[q.id] !== undefined
                      ? "bg-success/20 text-success"
                      : "bg-muted hover:bg-muted/80"
                  }`}
                >
                  {index + 1}
                </button>
              ))}
            </div>
          </CardContent>
        </Card>
      </div>
    );
  }

  // Pre-assignment screen (for all types)
  // Defaults to on, matching the instructor edit form's own default.
  const showCorrectAnswers =
    ((assignment.settings as { show_correct_answers?: boolean } | null)
      ?.show_correct_answers ?? true) && assignment.type === "quiz";

  return (
    <div className="max-w-2xl mx-auto space-y-6">
      <Button variant="ghost" onClick={() => router.back()}>
        <ArrowLeft className="h-4 w-4 mr-2" />
        Back to Course
      </Button>

      <Card>
        <CardHeader>
          <div className="flex items-center justify-between">
            <Badge>{assignment.type}</Badge>
            {assignment.due_date && (
              <span className="text-sm text-muted-foreground">
                Due: {new Date(assignment.due_date).toLocaleDateString()}
              </span>
            )}
          </div>
          <CardTitle className="text-2xl mt-2">{assignment.title}</CardTitle>
        </CardHeader>
        <CardContent className="space-y-6">
          {assignment.description && (
            <p className="text-muted-foreground">{assignment.description}</p>
          )}

          {assignment.instructions && (
            <div className="p-4 bg-muted rounded-lg">
              <h4 className="font-medium mb-2">Instructions</h4>
              <p className="text-sm text-muted-foreground whitespace-pre-wrap">{assignment.instructions}</p>
            </div>
          )}

          <div className="grid grid-cols-2 gap-4">
            <div className="p-4 border rounded-lg">
              <p className="text-sm text-muted-foreground">Points</p>
              <p className="text-xl font-semibold">{assignment.points_possible ?? "N/A"}</p>
            </div>
            {assignment.time_limit_minutes && (
              <div className="p-4 border rounded-lg">
                <p className="text-sm text-muted-foreground">Time Limit</p>
                <p className="text-xl font-semibold">{assignment.time_limit_minutes} min</p>
              </div>
            )}
            <div className="p-4 border rounded-lg">
              <p className="text-sm text-muted-foreground">Attempts</p>
              <p className="text-xl font-semibold">
                {previousSubmissions.length} / {assignment.attempts_allowed || 1}
              </p>
            </div>
            {assignment.type === "quiz" && (
              <div className="p-4 border rounded-lg">
                <p className="text-sm text-muted-foreground">Questions</p>
                <p className="text-xl font-semibold">{questions.length}</p>
              </div>
            )}
          </div>

          {reviewError && <Alert variant="error">{reviewError}</Alert>}

          {/* Previous attempts */}
          {previousSubmissions.length > 0 && (
            <div>
              <h4 className="font-medium mb-3">Previous Submissions</h4>
              <div className="space-y-2">
                {previousSubmissions.map((sub) => (
                  <div
                    key={sub.id}
                    className="flex items-center justify-between p-3 border rounded-lg"
                  >
                    <div>
                      <span className="font-medium">Attempt {sub.attempt_number}</span>
                      <span className="text-sm text-muted-foreground ml-2">
                        {sub.submitted_at && new Date(sub.submitted_at).toLocaleString()}
                      </span>
                    </div>
                    <div className="flex items-center gap-2">
                      {sub.status && (
                        <Badge variant={sub.status === "graded" ? "success" : "secondary"}>
                          {sub.status}
                        </Badge>
                      )}
                      {sub.final_score !== null && assignment.points_possible ? (
                        <Badge
                          variant={
                            sub.final_score / assignment.points_possible >= 0.7
                              ? "success"
                              : "warning"
                          }
                        >
                          {formatScorePercentage(
                            sub.final_score,
                            assignment.points_possible
                          )}
                        </Badge>
                      ) : null}
                      {showCorrectAnswers && (
                        <Button size="sm" variant="outline" onClick={() => loadReview(sub)}>
                          <FileText className="h-4 w-4 mr-2" />
                          Review
                        </Button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {canAttempt ? (
            <Button
              className="w-full"
              size="lg"
              onClick={assignment.type === "quiz" ? handleStartQuiz : handleStartWritten}
            >
              {previousSubmissions.length > 0
                ? (assignment.type === "quiz" ? "Retake Quiz" : "Submit Again")
                : (assignment.type === "quiz" ? "Start Quiz" : "Start Assignment")
              }
            </Button>
          ) : (
            <Alert>{refusal}</Alert>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
