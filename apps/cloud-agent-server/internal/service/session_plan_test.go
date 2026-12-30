package service

import "testing"

func TestPlanHasOpenStepsAndItems(t *testing.T) {
	completed := []byte(`{"items":[{"id":"s1","step":"One","status":"completed"},{"id":"s2","step":"Two","status":"cancelled"}]}`)
	if !planHasItems(completed) {
		t.Fatalf("expected completed plan to have items")
	}
	if planHasOpenSteps(completed) {
		t.Fatalf("expected completed/cancelled plan to have no open steps")
	}

	active := []byte(`{"items":[{"id":"s1","step":"One","status":"completed"},{"id":"s2","step":"Two","status":"in_progress"}]}`)
	if !planHasItems(active) || !planHasOpenSteps(active) {
		t.Fatalf("expected active plan to have items and open steps")
	}

	cleared := []byte(`{"items":[]}`)
	if planHasItems(cleared) || planHasOpenSteps(cleared) {
		t.Fatalf("expected cleared plan to have no items and no open steps")
	}
}
