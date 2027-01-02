package jobs

type Job struct{ Run func() int }

func Execute() int { return 1 }

func New() Job { return Job{Run: Execute} }

func Start() int { return New().Run() + Execute() }
