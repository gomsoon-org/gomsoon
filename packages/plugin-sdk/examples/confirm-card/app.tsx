import type { App, AppEntry, ChatProps } from "@gomsoon/plugin-sdk/app";

interface Question {
  id: string;
  question: string;
  detail: string;
}

export default ((app: App) => {
  const { Button, Card, Stack, Text } = app.ui;

  function Questions({ agentId }: ChatProps) {
    const waiting = app.useRequest<Question[]>("waiting", { agentId }, { refreshOn: ["changed"] });
    const answer = async (id: string, confirmed: boolean) => {
      const { taken } = await app.request<{ taken: boolean }>("answer", { id, confirmed });
      if (!taken) app.toast("That question was already answered");
      waiting.reload();
    };
    return (
      <>
        {(waiting.data ?? []).map((entry) => (
          <Card key={entry.id} label={entry.question}>
            <Text>
              <strong>{entry.question}</strong>
            </Text>
            {entry.detail ? <Text muted>{entry.detail}</Text> : null}
            <Stack row>
              <Button variant="primary" onPress={() => answer(entry.id, true)}>
                Confirm
              </Button>
              <Button onPress={() => answer(entry.id, false)}>Decline</Button>
            </Stack>
          </Card>
        ))}
      </>
    );
  }

  app.chat.addCard(Questions);
}) satisfies AppEntry;
