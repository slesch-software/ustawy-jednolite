# Ustawy Jednolite

Aplikacja (PWA) z aktualnymi tekstami przepisów dla kierowców i szkół jazdy. Zmiany są zaznaczone kolorem.

**Akty** (lista w pliku `akty.json`, można dopisywać kolejne):
- Prawo o ruchu drogowym (Dz.U. 1997 poz. 602)
- Ustawa o kierujących pojazdami (Dz.U. 2011 poz. 151)
- Rozporządzenie w sprawie szkolenia osób ubiegających się o uprawnienia do kierowania pojazdami, instruktorów i wykładowców (Dz.U. 2016 poz. 280)
- Rozporządzenie w sprawie egzaminowania osób ubiegających się o uprawnienia do kierowania pojazdami… oraz egzaminatorów (Dz.U. 2023 poz. 2659)
- Rozporządzenie w sprawie uzyskiwania uprawnień przez instruktorów i wykładowców (Dz.U. 2019 poz. 1200)

## Jak to działa
1. GitHub Actions (`.github/workflows/aktualizacja.yml`) dwa razy dziennie uruchamia `scripts/update.mjs`.
2. Skrypt pyta API Sejmu (https://api.sejm.gov.pl/eli) i pobiera:
   - dla ustaw: **tekst ujednolicony Kancelarii Sejmu** (PDF), a przy pierwszym uruchomieniu także ostatni tekst jednolity, żeby od razu było widać zmiany od jego ogłoszenia;
   - dla rozporządzeń: ostatni tekst jednolity albo tekst podstawowy oraz listę rozporządzeń zmieniających.
3. Tekst jest dzielony na artykuły i paragrafy. Jeśli coś się zmieniło, w `data/` zapisuje się nowa wersja (przechowywanych jest ostatnie 15).
4. Aplikacja (`index.html`) pokazuje tekst, zaznacza nowe, zmienione i uchylone przepisy, pokazuje różnice słowo po słowie oraz plakietki „wchodzi w życie”.

## Uruchomienie (jednorazowo)
1. Na GitHubie (konto `slesch-software`) utwórz repozytorium **ustawy-jednolite** (publiczne).
2. Wgraj wszystkie pliki z paczki, **razem z ukrytym folderem `.github`**.
3. **Settings → Actions → General → Workflow permissions** → zaznacz „Read and write permissions” → Save.
4. **Settings → Pages** → Source: „Deploy from a branch”, Branch: `main`, folder `/ (root)` → Save.
5. **Actions → Aktualizacja przepisów → Run workflow**. Pierwsze uruchomienie trwa 1–3 minuty i tworzy folder `data/`.
6. Aplikacja będzie pod adresem: https://slesch-software.github.io/ustawy-jednolite/

## Ustawienia
- Link do profilu na Facebooku: w `index.html`, na górze skryptu, `FB_URL`.
- Dodanie aktu: dopisz wiersz w `akty.json` (adres ELI z ISAP, np. `DU/1997/602`).

Teksty mają charakter informacyjny. Moc prawną mają wyłącznie akty ogłoszone w Dzienniku Ustaw.
