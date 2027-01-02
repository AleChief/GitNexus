package jobs

type Job struct{ Run func() int }

func Run() int { return 1 }

func New() Job { return Job{Run: Run} }

func Start() int { return New().Run() + Run() }
