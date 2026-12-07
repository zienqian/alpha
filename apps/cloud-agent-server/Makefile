.PHONY: run build build-server build-handsd test test-race tidy vet clean

SERVER_BIN := cloud-agent-server
HANDSD_BIN := handsd

run:
	go run ./cmd/server

build: build-server build-handsd

build-server:
	CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o bin/$(SERVER_BIN) ./cmd/server

build-handsd:
	CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o bin/$(HANDSD_BIN) ./cmd/handsd

test:
	go test -v ./...

test-race:
	go test -race -v ./...

vet:
	go vet ./...

tidy:
	go mod tidy

clean:
	rm -rf bin data coverage.out
